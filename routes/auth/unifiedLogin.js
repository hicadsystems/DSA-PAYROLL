/**
 * FILE: routes/auth/unifiedLogin.js
 *
 * Unified authentication for ALL personnel (DSA self-service):
 *   - Personnel (payslip, email)
 *   - Payroll admins (also get can_payroll flag, then go to /users/login for class)
 *
 * Ported from NAVY-PAYROLL without the emolument module.
 *
 * Password source: hr_employees.password (single source of truth)
 * Stored formats accepted at login: argon2, legacy md5 / ASP.NET PBKDF2,
 * and legacy plaintext. Any non-argon2 password that verifies is rehashed
 * to argon2 on the spot, so plaintext rows disappear as people log in.
 * Payroll users may also sign in with their payroll password (users table);
 * it is saved to hr_employees.password the first time if none is set.
 *
 * Routes:
 *   POST /auth/pre-login              ← replaces /users/pre-login
 *   POST /auth/logout                 ← clears hr_employees token
 *   POST /auth/change-password        ← updates hr_employees + users (sync)
 *   POST /auth/verify-identity ← replaces /users/pre-login/verify-identity
 *   POST /auth/reset-password  ← replaces /users/pre-login/reset-password
 *
 * What stays in /users:
 *   POST /login            — payroll full login (class selection)
 *   POST /logout           — clears payroll users token
 *   POST /refresh          — payroll token refresh
 *   POST /verify-identity  — payroll forgot password (requires class)
 *   POST /reset-password   — payroll forgot password reset (requires class)
 *   GET/POST/PUT/DELETE /  — user CRUD
 *
 * Token structure (pre-login, matches existing verifyToken exactly):
 * {
 *   user_id, full_name, email,
 *   role,           <- payroll role if in users table, else null
 *   primary_class,  <- payroll class if in users table, else null
 *   created_in,     <- officers DB name
 *   user_type,      <- PERSONNEL | PAYROLL_ADMIN
 * }
 *
 * Capabilities are returned in the login response body but NOT
 * embedded in the JWT.
 */

"use strict";

const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const router = express.Router();
const jwt = require("jsonwebtoken");
const pool = require("../../config/db");
const verifyToken = require("../../middware/authentication");
const { formatDisplayName, currentDisplayName } = require("../../utils/displayName");
const config = require("../../config");
const EmailProvider = require("../../providers/email");
const TermiiEmailProvider = require("../../providers/email.api");
const { applyReplacements } = require("../../utils/email_helper");
const companySettings = require("../../controllers/helpers/companySettings");
const {
  detectFormat,
  isHashed,
  hashPassword,
  verifyHashed,
} = require("../../utils/legacyPassword");

const SECRET = config.jwt.secret;
const OFFICERS_DB = () => process.env.DB_OFFICERS || config.databases.officers;

if (!SECRET) throw new Error("JWT_SECRET not set");

function generateOtp() {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

// Constant-time compare for legacy plaintext rows.
function plaintextEquals(a, b) {
  const x = Buffer.from(String(a), "utf8");
  const y = Buffer.from(String(b), "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Verify a typed password against whatever format hr_employees holds.
// Returns needsRehash=true when it verified against a non-argon2 value.
async function checkPassword(password, stored) {
  const format = detectFormat(stored);
  if (format === "unknown") return { ok: false, needsRehash: false };
  if (format === "plaintext") {
    const ok = plaintextEquals(password, stored);
    return { ok, needsRehash: ok };
  }
  const result = await verifyHashed(password, stored);
  return { ok: result.ok, needsRehash: result.needsRehash };
}

// ── Direct login with account number ─────────────────────────
// Most DSA personnel have no email or phone on file, so they sign in with
// User ID + bank account number (hr_employees.BankACNumber). Anyone who has a
// password set can still use it. Capabilities (incl. payroll) are resolved the
// same way for both.
function normAcct(v) {
  return String(v ?? "").replace(/[\s-]/g, "").trim();
}

// Per-User-ID lockout after repeated failures (in-memory, per process).
const LOGIN_MAX_FAILS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginFails = new Map(); // key -> { count, first }

function loginLockedFor(key) {
  const rec = loginFails.get(key);
  if (!rec) return 0;
  const age = Date.now() - rec.first;
  if (age > LOGIN_WINDOW_MS) {
    loginFails.delete(key);
    return 0;
  }
  return rec.count >= LOGIN_MAX_FAILS ? LOGIN_WINDOW_MS - age : 0;
}
function recordLoginFail(key) {
  const rec = loginFails.get(key);
  if (!rec || Date.now() - rec.first > LOGIN_WINDOW_MS) {
    loginFails.set(key, { count: 1, first: Date.now() });
  } else {
    rec.count += 1;
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of loginFails) {
    if (now - v.first > LOGIN_WINDOW_MS) loginFails.delete(k);
  }
}, LOGIN_WINDOW_MS).unref();

// Short-lived token issued by /verify-identity and required by
// /set-password, so a first-time password can only be set by someone
// who just proved the User ID + bank account number pair.
const SETUP_TOKEN_PURPOSE = "set-password";
const SETUP_TOKEN_TTL = "15m";

// ─────────────────────────────────────────────────────────────
// POST /auth/pre-login
// Replaces: POST /users/pre-login
//
// All personnel use this. Password checked against hr_employees.
// Returns capabilities so frontend can render the correct dashboard.
// Payroll admins additionally call POST /api/users/login for class.
// ─────────────────────────────────────────────────────────────
router.post("/pre-login", async (req, res) => {
  const user_id = (req.body.user_id || "").trim();
  // One field on the login page: account number OR password.
  // (account_number / password are still accepted for older clients.)
  const credential = String(
    req.body.credential ?? req.body.account_number ?? req.body.password ?? "",
  ).trim();

  if (!user_id || !credential) {
    return res
      .status(400)
      .json({ error: "User ID and account number or password are required" });
  }

  const lockKey = user_id.toUpperCase();
  const lockedMs = loginLockedFor(lockKey);
  if (lockedMs > 0) {
    return res.status(429).json({
      error: `Too many failed attempts. Try again in ${Math.ceil(lockedMs / 60000)} minute(s).`,
    });
  }
  const INVALID = "Invalid User ID, account number or password";
  const fail = () => {
    recordLoginFail(lockKey);
    return res.status(401).json({ error: INVALID });
  };

  try {
    pool.useDatabase(OFFICERS_DB());

    // ── 1. Verify against hr_employees ───────────────────────
    const [empRows] = await pool.query(
      `SELECT
         Empl_ID, Surname, OtherName, Title,
         email, gsm_number, payrollclass, BankACNumber,
         password, force_change, exittype
       FROM hr_employees
       WHERE Empl_ID = ?
       LIMIT 1`,
      [user_id],
    );

    if (!empRows.length) return fail();

    const emp = empRows[0];

    if (emp.exittype && emp.exittype.trim() !== "") {
      return res
        .status(403)
        .json({ error: "Account deactivated. Contact administrator." });
    }

    let authMethod = null;

    // ── 1a. Account number (works for everyone) ──────────────
    const storedAcct = normAcct(emp.BankACNumber);
    if (storedAcct.length >= 6 && plaintextEquals(normAcct(credential), storedAcct)) {
      authMethod = "account";
    }

    // ── 1b. Password (anyone who already has one set) ────────
    // argon2 -> verify natively; md5/identity(PBKDF2)/plaintext -> verify
    // then rehash to argon2 below.
    if (!authMethod && emp.password) {
      let result = { ok: false, needsRehash: false };
      try {
        result = await checkPassword(credential, emp.password);
      } catch (err) {
        console.error(`[pre-login] ${user_id}: verify threw:`, err);
      }

      if (result.ok) {
        authMethod = "password";

        // Verify-and-rehash: upgrade a verified legacy value to argon2 in
        // place. Transparent to the user; runs once per account.
        if (result.needsRehash) {
          try {
            const upgraded = await hashPassword(credential);
            await pool.query(
              "UPDATE hr_employees SET password = ?, password_changed_at = NOW() WHERE Empl_ID = ?",
              [upgraded, user_id],
            );
          } catch (err) {
            // Non-fatal: the user still authenticated. Log and continue.
            console.error(`Rehash failed for ${user_id}:`, err);
          }
        }
      }
    }

    // ── 1c. Payroll password (users table) ───────────────────
    // Payroll staff already sign in to the payroll with the password kept
    // in `users`, and most have never set a self-service password, so accept
    // that one too (same rules as the payroll login: active, not expired).
    // If no self-service password is set yet, save it as one (argon2) so
    // "Change password" on the staff dashboard works with it.
    if (!authMethod) {
      try {
        const [uRows] = await pool.query(
          "SELECT password, status, expiry_date FROM users WHERE user_id = ? LIMIT 1",
          [user_id],
        );
        const u = uRows[0];
        let expired = false;
        if (u && u.expiry_date) {
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          expired = new Date(u.expiry_date) < today;
        }
        if (
          u &&
          u.password &&
          String(u.status || "").toLowerCase() === "active" &&
          !expired &&
          plaintextEquals(credential, u.password)
        ) {
          authMethod = "password";
          if (!emp.password) {
            try {
              const hashed = await hashPassword(credential);
              await pool.query(
                "UPDATE hr_employees SET password = ?, password_changed_at = NOW() WHERE Empl_ID = ?",
                [hashed, user_id],
              );
            } catch (err) {
              // Non-fatal: the user still authenticated.
              console.error(`[pre-login] ${user_id}: saving password failed:`, err);
            }
          }
        }
      } catch (err) {
        console.error(`[pre-login] ${user_id}: payroll password check failed:`, err);
      }
    }

    if (!authMethod) return fail();

    loginFails.delete(lockKey);

    // ── 2. Resolve capabilities (same for both sign-in methods) ─
    const capabilities = await resolveCapabilities(user_id);

    // ── 3. Determine user type ────────────────────────────────
    const userType = capabilities.can_payroll ? "PAYROLL_ADMIN" : "PERSONNEL";

    // ── 4. Build full name ────────────────────────────────────
    // "Rank Surname O." (utils/displayName.js, shared with the dashboard)
    const full_name = formatDisplayName(emp);

    // ── 5. Pull payroll role + class if admin ─────────────────
    // Keeps token compatible with existing verifyToken middleware
    let payrollRole = null;
    let primaryClass = null;

    if (capabilities.can_payroll) {
      const [pRows] = await pool.query(
        "SELECT user_role, primary_class FROM users WHERE user_id = ? LIMIT 1",
        [user_id],
      );
      if (pRows.length) {
        payrollRole = pRows[0].user_role;
        primaryClass = pRows[0].primary_class;
      }
    }

    // ── 6. Issue pre-login JWT ────────────────────────────────
    const tokenPayload = {
      user_id,
      full_name,
      name: `${emp.Surname?.trim()} ${emp.OtherName?.trim() || ""}`.trim(),
      rank: emp.Title?.trim()?.toUpperCase()?.replace(/\./g, ""), // e.g. "CPT" from "Capt."
      email: emp.email || null,
      role: payrollRole, // null for non-payroll
      primary_class: primaryClass, // null for non-payroll
      created_in: OFFICERS_DB(),
      user_type: userType,
      auth_method: authMethod, // "account" | "password"
    };

    const token = jwt.sign(tokenPayload, SECRET, { expiresIn: "8h" });

    // ── 7. Persist token to hr_employees ─────────────────────
    await pool.query("UPDATE hr_employees SET token = ? WHERE Empl_ID = ?", [
      token,
      user_id,
    ]);

    // ── 8. Fetch available classes for payroll admins ─────────
    let available_classes = [];
    if (capabilities.can_payroll) {
      const [cRows] = await pool.query(
        `SELECT db_name, classname AS display_name
         FROM py_payrollclass WHERE status = 'active'
         ORDER BY db_name ASC`,
      );
      available_classes = cRows;
    }

    console.log(`✅ Pre-login: ${user_id} (${userType})`);

    return res.json({
      message: "✅ Pre-login successful",
      token,
      user: {
        user_id,
        full_name,
        email: emp.email || null,
        role: payrollRole,
        primary_class: primaryClass,
        user_type: userType,
        force_change: emp.force_change === 1,
      },
      capabilities,
      available_classes,
    });
  } catch (err) {
    console.error("❌ Pre-login error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/logout
// Clears token from hr_employees.
// Payroll logout (users.token) is handled by POST /api/users/logout.
// ─────────────────────────────────────────────────────────────
// CURRENT DISPLAY NAME
// The name in the token is fixed at login; this reads hr_employees now so
// the greeting and header follow a rank or name change straight away.
router.get("/me/display-name", verifyToken, async (req, res) => {
  const full_name = await currentDisplayName(req.user_id, req.user_fullname);
  res.json({ user_id: req.user_id, full_name });
});

router.post("/logout", async (req, res) => {
  const bearerHeader = req.headers["authorization"];
  const token = bearerHeader?.startsWith("Bearer ")
    ? bearerHeader.split(" ")[1]
    : null;

  if (!token) return res.status(204).send();

  try {
    let decoded;
    try {
      decoded = jwt.verify(token, SECRET);
    } catch {
      return res.status(204).send();
    }

    pool.useDatabase(OFFICERS_DB());
    await pool.query("UPDATE hr_employees SET token = NULL WHERE Empl_ID = ?", [
      decoded.user_id,
    ]);
    return res.status(204).send();
  } catch (err) {
    console.error("❌ Auth logout error:", err);
    return res.status(204).send();
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/change-password
// Updates hr_employees.password (source of truth).
// Syncs to users.password so payroll full login still works.
// ─────────────────────────────────────────────────────────────
router.post("/change-password", async (req, res) => {
  const bearerHeader = req.headers["authorization"];
  const token = bearerHeader?.startsWith("Bearer ")
    ? bearerHeader.split(" ")[1]
    : null;

  if (!token) return res.status(401).json({ error: "Token required" });

  let decoded;
  try {
    decoded = jwt.verify(token, SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }

  const { old_password, new_password } = req.body;

  if (!old_password || !new_password)
    return res
      .status(400)
      .json({ error: "old_password and new_password are required" });
  if (new_password.length < 6)
    return res
      .status(400)
      .json({ error: "Password must be at least 6 characters" });
  if (old_password === new_password)
    return res
      .status(400)
      .json({ error: "New password must differ from current password" });

  try {
    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      "SELECT password FROM hr_employees WHERE Empl_ID = ? LIMIT 1",
      [decoded.user_id],
    );

    const check = rows.length
      ? await checkPassword(old_password, rows[0].password)
      : { ok: false };
    if (!check.ok) {
      return res.status(401).json({ error: "Current password is incorrect" });
    }

    const newPwdhash = await hashPassword(new_password);

    await pool.query(
      `UPDATE hr_employees
       SET password = ?, force_change = 0, password_changed_at = NOW()
       WHERE Empl_ID = ?`,
      [newPwdhash, decoded.user_id],
    );

    return res.json({ message: "Password changed successfully" });
  } catch (err) {
    console.error("❌ Change password error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/verify-identity
// Replaces: POST /users/pre-login/verify-identity
// No class required — checks hr_employees directly.
// ─────────────────────────────────────────────────────────────
router.post("/verify-identity", async (req, res) => {
  const { user_id, ac_number } = req.body;

  if (!user_id || !ac_number) {
    return res
      .status(400)
      .json({ error: "User ID and Account Number are required" });
  }

  try {
    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      `SELECT Empl_ID, Surname, OtherName, Title, exittype, BankACNumber,
        force_change, password 
       FROM hr_employees WHERE Empl_ID = ? AND BankACNumber = ? LIMIT 1`,
      [user_id, ac_number],
    );

    if (!rows.length) {
      return res
        .status(404)
        .json({ error: "User not found. Please check your User ID." });
    }

    const emp = rows[0];

    if (emp.exittype && emp.exittype.trim() !== "") {
      return res
        .status(403)
        .json({ error: "Account deactivated. Contact administrator." });
    }

    // const storedName = [emp.Title, emp.Surname, emp.OtherName]
    //   .filter(Boolean)
    //   .map((s) => s.trim())
    //   .join(" ")
    //   .toLowerCase();
    // const inputName = full_name.trim().toLowerCase();

    // // Accept full title+name match OR surname+othername match
    // const nameOk =
    //   storedName === inputName ||
    //   `${emp.Surname} ${emp.OtherName}`.trim().toLowerCase() === inputName ||
    //   emp.Surname?.trim().toLowerCase() === inputName;

    // if (!nameOk) {
    //   return res.status(401).json({
    //     error:
    //       "Identity verification failed. Incorrect: Full Name. Please check and try again.",
    //   });
    // }

    // First-time flow is open when the account is flagged force_change, or
    // has no real (hashed) password yet — legacy plaintext counts as unset.
    const firstTimeAllowed =
      Number(emp.force_change) === 1 || !isHashed(emp.password);

    if (!firstTimeAllowed) {
      return res.status(400).json({
        error:
          "password has been set. if you forgot your password, use the forgot password link",
      });
    }

    const setup_token = jwt.sign(
      { user_id: emp.Empl_ID, purpose: SETUP_TOKEN_PURPOSE },
      SECRET,
      { expiresIn: SETUP_TOKEN_TTL },
    );

    return res.json({
      message: "Identity verified successfully",
      user: { user_id: emp.Empl_ID },
      setup_token,
    });
  } catch (err) {
    console.error("❌ Forgot verify-identity error:", err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/forgot/forgot-password
// Replaces: POST /users/pre-login/forgot-password
// Resets in hr_employees, syncs to users if payroll user.
// ─────────────────────────────────────────────────────────────
router.post("/forgot-password", async (req, res) => {
  const { user_id, email } = req.body;

  if (!user_id || !email) {
    return res.status(400).json({ error: "All fields are required" });
  }

  const genericRes = {
    message:
      "If an account matching that information exists, a link will be sent to the associated email to set your password.",
    user_id,
  };

  try {
    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      `SELECT Empl_ID, email, exittype
       FROM hr_employees WHERE Empl_ID = ? AND email = ? LIMIT 1`,
      [user_id, email],
    );

    // No match, OR account deactivated — identical response either way.
    if (!rows.length || (rows[0].exittype && rows[0].exittype.trim() !== "")) {
      console.warn(`[forgot-password] no match or inactive: ${user_id}`);
      return res.json(genericRes);
    }

    const emp = rows[0];

    // Generate token + hash
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto
      .createHash("sha256")
      .update(rawToken)
      .digest("hex");
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 min

    // Persist — overwrites any prior pending token for this user
    await pool.query(
      `UPDATE hr_employees
       SET reset_hash = ?, reset_expires_at = ?
       WHERE Empl_ID = ?`,
      [tokenHash, expiresAt, emp.Empl_ID],
    );

    // Build email
    const RESET_URL = `${process.env.BASE_URL}/reset-password.html?token=${rawToken}`;

    const templateHtml = fs.readFileSync(
      path.join(__dirname, "../../templates/password-reset-link.html"),
      "utf-8",
    );

    const html = applyReplacements(templateHtml, {
      RESET_URL,
      COMPANY_NAME: (await companySettings.getProfile()).name
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    });

    await EmailProvider.sendMessage({
      to: emp.email,
      subject: "Password Reset",
      html,
      text: "",
      from: "DSA Payroll",
    });

    console.log(`✅ Password reset link sent for ${user_id}`);
    return res.json(genericRes);
  } catch (err) {
    console.error("❌ Forgot reset-password error:", err);
    return res.json(genericRes); // still generic — no distinguishable error path
  }
});

// ─────────────────────────────────────────────────────────────
// NEW!!!
// POST /auth/forgot/forgot-password-otp
// Resets in hr_employees, syncs to users if payroll user.
// Sends OTP instead of Magic Link
// ─────────────────────────────────────────────────────────────
router.post("/forgot-password-otp", async (req, res) => {
  const { user_id, email } = req.body;

  if (!user_id || !email) {
    return res.status(400).json({ error: "All fields are required" });
  }

  const genericRes = {
    message:
      "If an account matching that information exists, a link will be sent to the associated email to set your password.",
    user_id,
  };

  try {
    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      `SELECT Empl_ID, email, exittype
       FROM hr_employees WHERE Empl_ID = ? AND email = ? LIMIT 1`,
      [user_id, email],
    );

    // No match, OR account deactivated — identical response either way.
    if (!rows.length || (rows[0].exittype && rows[0].exittype.trim() !== "")) {
      console.warn(`[forgot-password] no match or inactive: ${user_id}`);
      return res.json(genericRes);
    }

    const emp = rows[0];

    // Generate token + hash
    const rawToken = generateOtp();
    const tokenHash = crypto
      .createHash("sha256")
      .update(`${user_id}:${rawToken}`)
      .digest("hex");
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 min

    // Persist — overwrites any prior pending token for this user
    await pool.query(
      `UPDATE hr_employees
       SET reset_hash = ?, reset_expires_at = ?
       WHERE Empl_ID = ?`,
      [tokenHash, expiresAt, emp.Empl_ID],
    );

    // // Build email
    // const RESET_URL = `${process.env.BASE_URL}/reset-password.html`;

    // const templateHtml = fs.readFileSync(
    //   path.join(__dirname, "../../templates/password-reset-otp.html"),
    //   "utf-8",
    // );

    // const html = applyReplacements(templateHtml, {
    //   OTP_CODE: rawToken,
    //   OTP_PAGE_URL: RESET_URL,
    // });

    // await EmailProvider.sendMessage({
    //   to: emp.email,
    //   subject: "Password Reset",
    //   html,
    //   text: "",
    //   from: "DSA Payroll",
    // });

    // using termii api otp

    await TermiiEmailProvider.sendOTP({
      email_address: emp.email,
      code: rawToken,
    });
    console.log(`✅ Password reset link sent for ${user_id}`);
    return res.json(genericRes);
  } catch (err) {
    console.error("❌ Forgot reset-password error:", err);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

// ---------------------------------------------------------------------------
// GET /auth/verify-reset-token?token=...
// Called by the frontend reset page on load to check validity BEFORE
// showing the new-password form.
// ---------------------------------------------------------------------------
router.get("/verify-reset-token", async (req, res) => {
  const { token } = req.query;

  if (!token) {
    return res.status(400).json({ valid: false, reason: "missing" });
  }

  try {
    pool.useDatabase(OFFICERS_DB());

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    const [rows] = await pool.query(
      `SELECT Empl_ID, reset_expires_at
       FROM hr_employees WHERE reset_hash = ? LIMIT 1`,
      [tokenHash],
    );

    if (!rows.length) {
      return res.status(400).json({ valid: false, reason: "invalid" });
    }

    const emp = rows[0];

    if (new Date(emp.reset_expires_at) < new Date()) {
      return res.status(400).json({ valid: false, reason: "expired" });
    }

    return res.json({ valid: true });
  } catch (err) {
    console.error("❌ verify-reset-token error:", err);
    return res.status(500).json({ valid: false, reason: "server_error" });
  }
});

// ---------------------------------------------------------------------------
// GET /auth/verify-reset-otp?token=...
// Called by the frontend otp page on load to check validity BEFORE REDIRECTING
// showing the new-password form.
// ---------------------------------------------------------------------------
router.patch("/verify-reset-otp", async (req, res) => {
  const { user_id, otp } = req.body || {};

  if (!otp || !user_id) {
    return res.status(400).json({ valid: false, reason: "missing" });
  }

  try {
    pool.useDatabase(OFFICERS_DB());

    const tokenHash = crypto
      .createHash("sha256")
      .update(`${user_id}:${otp}`)
      .digest("hex");

    const [rows] = await pool.query(
      `SELECT Empl_ID, reset_expires_at
       FROM hr_employees WHERE reset_hash = ? LIMIT 1`,
      [tokenHash],
    );

    if (!rows.length) {
      return res.status(400).json({ valid: false, reason: "invalid" });
    }

    const emp = rows[0];

    if (new Date(emp.reset_expires_at) < new Date()) {
      return res.status(400).json({ valid: false, reason: "expired" });
    }

    return res.json({ valid: true });
  } catch (err) {
    console.error("❌ verify-reset-token error:", err);
    return res.status(500).json({ valid: false, reason: "server_error" });
  }
});

// ─────────────────────────────────────────────────────────────
// POST /auth/forgot/reset-password
// Replaces: POST /users/pre-login/reset-password
// Resets in hr_employees, syncs to users if payroll user.
// ─────────────────────────────────────────────────────────────
router.post("/reset-password", async (req, res) => {
  const { token, new_password } = req.body;

  if (!token || !new_password) {
    return res
      .status(400)
      .json({ error: "Token and new password are required" });
  }

  if (new_password.length < 6) {
    return res
      .status(400)
      .json({ error: "Password must be at least 6 characters" });
  }

  try {
    pool.useDatabase(OFFICERS_DB());

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    const [rows] = await pool.query(
      `SELECT Empl_ID, Surname, OtherName, Title, exittype, reset_expires_at
       FROM hr_employees WHERE reset_hash = ? LIMIT 1`,
      [tokenHash],
    );

    if (!rows.length) {
      return res.status(400).json({ error: "invalid" });
    }

    const emp = rows[0];

    if (emp.exittype && emp.exittype.trim() !== "") {
      return res
        .status(403)
        .json({ error: "Account deactivated. Contact administrator." });
    }

    if (new Date(emp.reset_expires_at) < new Date()) {
      return res.status(400).json({ error: "expired" });
    }

    const passwordHash = await hashPassword(new_password);

    // Update password AND clear the reset token in the same statement —
    // this makes the token single-use; it can't be replayed after success.
    await pool.query(
      `UPDATE hr_employees
       SET password = ?, reset_hash = NULL, reset_expires_at = NULL, force_change = 0, password_changed_at = NOW()
       WHERE Empl_ID = ?`,
      [passwordHash, emp.Empl_ID],
    );

    console.log(`✅ Password reset completed for ${emp.Empl_ID}`);
    return res.json({ message: "Password reset successful" });
  } catch (err) {
    console.error("❌ reset-password error:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

// ─────────────────────────────────────────────────────────────
// NEW !!!
// POST /auth/forgot/set-password
// Resets in hr_employees, syncs to users if payroll user.
// ─────────────────────────────────────────────────────────────
router.post("/set-password", async (req, res) => {
  const { user_id, new_password, setup_token } = req.body;

  if (!user_id || !new_password) {
    return res
      .status(400)
      .json({ error: "User ID and New password are required" });
  }

  // Must come straight from /verify-identity for this same user.
  let setup;
  try {
    setup = jwt.verify(setup_token || "", SECRET);
  } catch {
    return res.status(401).json({
      error: "Verification expired. Please verify your identity again.",
    });
  }
  if (
    setup.purpose !== SETUP_TOKEN_PURPOSE ||
    String(setup.user_id) !== String(user_id).trim()
  ) {
    return res.status(403).json({ error: "Verification mismatch" });
  }

  if (new_password.length < 6) {
    return res
      .status(400)
      .json({ error: "Password must be at least 6 characters" });
  }

  try {
    pool.useDatabase(OFFICERS_DB());

    const [rows] = await pool.query(
      `SELECT Empl_ID, Surname, OtherName, Title, exittype, force_change, password
       FROM hr_employees WHERE Empl_ID = ? LIMIT 1`,
      [user_id],
    );

    if (!rows.length) {
      return res.status(400).json({ error: "invalid" });
    }

    const emp = rows[0];

    if (emp.exittype && emp.exittype.trim() !== "") {
      return res
        .status(403)
        .json({ error: "Account deactivated. Contact administrator." });
    }

    // Same eligibility rule as /verify-identity.
    if (Number(emp.force_change) !== 1 && isHashed(emp.password)) {
      return res.status(400).json({
        error:
          "password has been set. if you forgot your password, use the forgot password link",
      });
    }

    const passwordHash = await hashPassword(new_password);

    // Update password AND clear the reset token in the same statement —
    // this makes the token single-use; it can't be replayed after success.
    await pool.query(
      `UPDATE hr_employees
       SET password = ?, reset_hash = NULL, reset_expires_at = NULL, force_change = 0, password_changed_at = NOW()
       WHERE Empl_ID = ?`,
      [passwordHash, emp.Empl_ID],
    );

    console.log(`✅ Password reset completed for ${emp.Empl_ID}`);
    return res.json({ message: "Password reset successful" });
  } catch (err) {
    console.error("❌ reset-password error:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

// ─────────────────────────────────────────────────────────────
// HELPER: resolveCapabilities
// DSA has no emolument module, so only the payroll flag is looked up.
// ─────────────────────────────────────────────────────────────
async function resolveCapabilities(userId) {
  pool.useDatabase(OFFICERS_DB());

  const [payrollRows] = await pool.query(
    "SELECT user_id FROM users WHERE user_id = ? LIMIT 1",
    [userId],
  );

  return {
    can_payroll: payrollRows.length > 0,
    can_emolument: false,
    can_view_payslip: true,
    can_access_email: true,
    emol_roles: [],
  };
}

module.exports = router;
module.exports.resolveCapabilities = resolveCapabilities;
