// ============================================================================
// routes/utilities/restore-db.js   (mounted at /api/restore-db)
//
// Database Restore page. A restore is two steps:
//
//   POST /analyze   upload a backup (or pick one already on the server).
//                   The file is read once and checked; the answer lists the
//                   tables, views, procedures and events it holds, which
//                   belong to this class and which to the master database.
//   POST /restore   restore the parts the user ticked, in "replace" or
//                   "merge" mode. Progress comes over /progress/:id (SSE).
//
// Safety rules:
//   - Needs the "Database Restore" menu (or a backup super admin role).
//   - The file must come from this class (or be this class + master).
//     Files that switch to or create other databases, or hold statements a
//     backup never needs (GRANT, DROP DATABASE, client shell commands...),
//     are refused.
//   - Restoring master data (personnel, users, roles, lookups, or anything
//     other classes read) is a master restore: super admin only, typed
//     confirmation, and every class is closed to users while it runs.
//   - Stored procedures, events and triggers are program code (an old copy
//     undoes later fixes): super admin only, and never ticked by default.
//     Any other restore closes only this class.
//   - One backup or restore at a time; running database work is given time
//     to finish first.
//   - A safety backup of what is about to be replaced is always taken first;
//     if it fails, nothing is restored.
// ============================================================================

const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { AsyncResource } = require("async_hooks");
const multer = require("multer");
const jwt = require("jsonwebtoken");
const mysql = require("mysql2/promise");
const { pipeline } = require("stream");
const dbConfig = require("../../config/db-config");
const pool = require("../../config/db");
const verifyToken = require("../../middware/authentication");
const { requireMenu, isSuperAdmin, clearCache } = require("../../middware/backupAuth");
const maintenance = require("../../lib/maintenance");
const { analyzeDump, openDump, createRestoreFilter } = require("../../services/backup/dumpFormat");
const { withCredentials, spawnTool, tailCollector } = require("../../services/backup/mysqlCli");
const {
  createBackup,
  listBackups,
  resolveBackupFile,
  classNames,
} = require("../../services/backup/backupRunner");

const router = express.Router();
const canRestore = [verifyToken, requireMenu("database-restore")];

const RESTORE_DIR = path.join(process.cwd(), "restores");
const HISTORY_FILE = path.join(RESTORE_DIR, "restore-history.json");
const MASTER_CONFIRM = "RESTORE MASTER";
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const QUIET_WAIT_MS = 60 * 1000;

if (!fs.existsSync(RESTORE_DIR)) fs.mkdirSync(RESTORE_DIR, { recursive: true });

// Uploads waiting for a restore are only known to this process, so any
// upload left from an earlier run can never be restored: remove it.
for (const f of fs.readdirSync(RESTORE_DIR)) {
  if (f === path.basename(HISTORY_FILE)) continue;
  try {
    const full = path.join(RESTORE_DIR, f);
    if (fs.statSync(full).isFile()) fs.rmSync(full, { force: true });
  } catch {}
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, RESTORE_DIR),
    filename: (req, file, cb) =>
      cb(null, `${Date.now()}_${crypto.randomBytes(4).toString("hex")}_${file.originalname.replace(/[^a-zA-Z0-9.-]/g, "_")}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const name = file.originalname.toLowerCase();
    if (name.endsWith(".sql") || name.endsWith(".gz")) return cb(null, true);
    cb(new Error("Choose a .sql or .sql.gz backup file."), false);
  },
});

// ----------------------------------------------------------------------------
// State: analysed files waiting for a restore, and progress streams
// ----------------------------------------------------------------------------
const pending = new Map(); // uploadId → { userId, classDb, path, temp, label, manifest, at }
const sessions = new Map(); // sessionId → { userId, clients: [], progress }

setInterval(() => {
  for (const [id, p] of pending) {
    if (Date.now() - p.at > UPLOAD_TTL_MS) dropPending(id);
  }
}, 10 * 60 * 1000).unref();

function dropPending(id) {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  if (p.temp) fs.rm(p.path, { force: true }, () => {});
}

function broadcast(sessionId, progress) {
  const s = sessions.get(sessionId);
  if (!s) return;
  s.progress = progress;
  const data = `data: ${JSON.stringify(progress)}\n\n`;
  for (const c of s.clients) {
    try {
      c.write(data);
    } catch {}
  }
}

function closeSession(sessionId) {
  setTimeout(() => {
    const s = sessions.get(sessionId);
    if (!s) return;
    for (const c of s.clients) {
      try {
        c.end();
      } catch {}
    }
    sessions.delete(sessionId);
  }, 5000);
}

// ----------------------------------------------------------------------------
// History
// ----------------------------------------------------------------------------
function loadHistory() {
  try {
    const list = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function saveHistory(list) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(list, null, 2));
}
function addHistory(entry) {
  const list = loadHistory();
  list.push({ id: Date.now(), date: new Date().toISOString(), ...entry });
  saveHistory(list);
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------
function userOf(req) {
  return { id: req.user_id, name: req.user_fullname || req.user_id };
}

function fail(res, status, error, extra = {}) {
  return res.status(status).json({ success: false, error, ...extra });
}

async function classDbs() {
  const config = await dbConfig.getConfig();
  const set = new Set(Object.values(config.databases || {}).filter(Boolean));
  try {
    const [rows] = await pool.query("SELECT db_name FROM py_payrollclass");
    for (const r of rows) if (r.db_name) set.add(r.db_name);
  } catch {}
  return [...set];
}

/** Lower-case names of tables that exist in any class database other than master. */
async function otherClassTables(master) {
  const dbs = (await classDbs()).filter((d) => d !== master);
  if (!dbs.length) return new Set();
  const [rows] = await pool.query(
    `SELECT DISTINCT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (?)`,
    [dbs],
  );
  return new Set(rows.map((r) => String(r.t).toLowerCase()));
}

/**
 * Check an analysed file against the class the user is in and describe it
 * for the page. Returns { manifest, problems }.
 */
async function buildManifest(analysis, { target, master, names, label }) {
  const problems = [...analysis.problems];
  const warnings = [];
  const nameOf = (db) => (names[db] ? `${names[db]} (${db})` : db);
  const allowed = new Set([target, master]);

  const fileDbs = analysis.databases.map((d) => d.name);
  if (!fileDbs.length || analysis.databases.every((d) => d.items.length === 0)) {
    problems.push("The file holds no tables. It may not be a database backup.");
  }
  if (fileDbs.some((d) => !d)) {
    problems.push(
      "This file does not say which database it was taken from, so it cannot be checked. " +
        "Use a backup made by this system or by mysqldump.",
    );
  }
  for (const db of fileDbs) {
    if (db && !allowed.has(db)) {
      problems.push(
        `This backup is from ${nameOf(db)}, but you are logged in to ${nameOf(target)}. ` +
          "Log in to that class to restore it.",
      );
    }
  }
  if (target !== master && fileDbs.length && fileDbs.every((d) => d === master)) {
    problems.push(
      `This backup only holds the master database (${nameOf(master)}). ` +
        "Log in to that class to restore it.",
    );
  }
  for (const db of [...analysis.usedDbs, ...analysis.createdDbs]) {
    if (!allowed.has(db)) problems.push(`The file switches to another database (${db}).`);
  }
  if (!analysis.completed) {
    if (analysis.format === "hicad") problems.push("The backup file is incomplete (it was cut short).");
    else warnings.push("The file does not end with mysqldump's \"Dump completed\" line. It may be incomplete.");
  }

  const shared = await otherClassTables(master);
  const masterTables = new Set(pool.getMasterTables().map((t) => t.toLowerCase()));

  // Triggers on the live tables run for every row a merge adds.
  const liveTriggers = new Map(); // "db|table" → count
  try {
    const [trg] = await pool.query(
      `SELECT EVENT_OBJECT_SCHEMA AS db, EVENT_OBJECT_TABLE AS t, COUNT(*) AS n
         FROM information_schema.TRIGGERS
        WHERE EVENT_OBJECT_SCHEMA IN (?)
        GROUP BY EVENT_OBJECT_SCHEMA, EVENT_OBJECT_TABLE`,
      [[...allowed]],
    );
    for (const r of trg) liveTriggers.set(`${r.db}|${String(r.t).toLowerCase()}`, Number(r.n));
  } catch {}

  const databases = analysis.databases
    .filter((d) => d.name && allowed.has(d.name))
    .map((d) => {
      const isMaster = d.name === master;
      return {
        name: d.name,
        className: names[d.name] || d.name,
        role: d.name === target ? (isMaster ? "class+master" : "class") : "master",
        items: d.items.map((it) => {
          let sharedItem = false;
          if (isMaster) {
            if (it.kind === "routines" || it.kind === "events") sharedItem = true;
            else {
              const n = String(it.name).toLowerCase();
              sharedItem = masterTables.has(n) || !shared.has(n);
            }
          }
          return {
            key: it.key,
            kind: it.kind,
            name: it.name,
            bytes: it.bytes,
            hasData: it.hasData,
            hasStructure: it.hasStructure,
            liveTriggers:
              it.kind === "table" ? liveTriggers.get(`${d.name}|${String(it.name).toLowerCase()}`) || 0 : 0,
            hasTriggers: it.kind === "table" && it.hasTriggers && it.hasStructure,
            // Stored procedures, events and triggers are program code: an
            // old copy undoes later fixes. Super admin only (see /restore).
            runsCode: it.kind === "routines" || it.kind === "events" || (it.kind === "table" && it.hasTriggers && it.hasStructure),
            shared: sharedItem,
            // Restoring it changes data other classes use (or another class's data).
            affectsAllClasses: isMaster && (sharedItem || target !== master),
          };
        }),
      };
    });

  const meta = analysis.meta || {};
  return {
    problems,
    manifest: {
      file: label,
      format: analysis.format,
      gzip: analysis.gzip,
      fileBytes: analysis.fileBytes,
      createdAt: meta.createdAt || null,
      createdBy: meta.createdBy || null,
      backupType: meta.type || null,
      sourceClass: meta.class || analysis.headerDb || null,
      target,
      targetClassName: names[target] || target,
      master,
      masterClassName: names[master] || master,
      databases,
      warnings,
      problems,
    },
  };
}

/** Wait for running queries on these databases to finish. */
async function waitForQuiet(dbs, onWait) {
  const until = Date.now() + QUIET_WAIT_MS;
  for (;;) {
    let busy = [];
    try {
      const [rows] = await pool.query(
        `SELECT ID, DB, TIME, LEFT(INFO, 80) AS info
           FROM information_schema.PROCESSLIST
          WHERE ID <> CONNECTION_ID()
            AND COMMAND NOT IN ('Sleep', 'Daemon', 'Binlog Dump', 'Killed')
            AND USER <> 'event_scheduler'
            AND DB IN (?)`,
        [dbs],
      );
      busy = rows;
    } catch (e) {
      console.warn("Could not read the process list:", e.message);
      return;
    }
    if (!busy.length) return;
    if (Date.now() > until) {
      throw new Error(
        `${busy.length} database task(s) are still running (for example a payroll calculation). ` +
          "Nothing was restored. Try again when they have finished.",
      );
    }
    onWait(busy.length);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ----------------------------------------------------------------------------
// Progress stream (token in the query string: EventSource cannot send headers)
// ----------------------------------------------------------------------------
router.get("/progress/:sessionId", (req, res) => {
  let decoded;
  try {
    decoded = jwt.verify(String(req.query.token || ""), process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Please log in" });
  }
  const s = sessions.get(req.params.sessionId);
  if (!s) return res.status(404).json({ error: "Unknown restore" });
  if (String(s.userId) !== String(decoded.user_id)) return res.status(403).json({ error: "Not your restore" });

  if (req.session) {
    for (const m of ["save", "touch", "reload", "destroy"]) req.session[m] = (cb) => cb && cb();
  }
  res.removeHeader("Set-Cookie");
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.write(`data: ${JSON.stringify(s.progress)}\n\n`);
  s.clients.push(res);

  const keepalive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(keepalive);
    }
  }, 20000);
  req.on("close", () => {
    clearInterval(keepalive);
    const i = s.clients.indexOf(res);
    if (i !== -1) s.clients.splice(i, 1);
  });
});

// ----------------------------------------------------------------------------
// Page info
// ----------------------------------------------------------------------------
router.get("/status", ...canRestore, async (req, res) => {
  let connection;
  try {
    const config = await dbConfig.getConfig();
    connection = await mysql.createConnection({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
    });
    await connection.ping();
    res.json({ status: "connected", engine: "mysql", operation: maintenance.publicStatus() });
  } catch (err) {
    res.json({ status: "disconnected", error: err.message });
  } finally {
    if (connection) await connection.end().catch(() => {});
  }
});

router.get("/database", ...canRestore, async (req, res) => {
  try {
    const names = await classNames();
    const master = pool.getMasterDb();
    res.json({
      database: req.current_class,
      class_name: names[req.current_class] || req.current_class,
      master,
      master_class_name: names[master] || master,
      is_master_class: req.current_class === master,
      super_admin: isSuperAdmin(req),
      master_confirm_text: MASTER_CONFIRM,
      primary_class: req.primary_class,
      user_info: { user_id: req.user_id, full_name: req.user_fullname, role: req.user_role },
    });
  } catch (err) {
    fail(res, 500, "Could not read the payroll class.");
  }
});

/** Backups of this class already on the server (to restore without uploading). */
router.get("/server-backups", ...canRestore, async (req, res) => {
  try {
    const names = await classNames();
    res.json({ backups: listBackups(req.current_class, names[req.current_class] || req.current_class) });
  } catch (err) {
    fail(res, 500, "Could not list backups.");
  }
});

// ----------------------------------------------------------------------------
// Step 1: analyse
// ----------------------------------------------------------------------------
router.post("/analyze", ...canRestore, (req, res) => {
  // Bound so the request's database context (AsyncLocalStorage) survives
  // multer's stream callbacks.
  upload.single("file")(req, res, AsyncResource.bind(async (uploadErr) => {
    if (uploadErr) {
      const msg =
        uploadErr instanceof multer.MulterError && uploadErr.code === "LIMIT_FILE_SIZE"
          ? "File too large. Max 10GB."
          : uploadErr.message;
      return fail(res, 400, msg);
    }
    const target = req.current_class;
    let filePath;
    let temp = false;
    let label;
    try {
      const names = await classNames();
      if (req.file) {
        filePath = req.file.path;
        temp = true;
        label = req.file.originalname;
      } else if (req.body && req.body.backupFile) {
        filePath = resolveBackupFile(req.body.backupFile, target, names[target] || target);
        if (!filePath) return fail(res, 404, "That backup file was not found for this class.");
        label = req.body.backupFile;
      } else {
        return fail(res, 400, "Choose a backup file.");
      }

      const analysis = await analyzeDump(filePath);
      const { manifest, problems } = await buildManifest(analysis, {
        target,
        master: pool.getMasterDb(),
        names,
        label,
      });

      if (problems.length) {
        if (temp) fs.rm(filePath, { force: true }, () => {});
        return res.status(422).json({ success: false, error: problems[0], problems, manifest });
      }

      // One analysed file per user at a time.
      for (const [id, p] of pending) if (String(p.userId) === String(req.user_id)) dropPending(id);
      const uploadId = crypto.randomUUID();
      pending.set(uploadId, {
        userId: req.user_id,
        classDb: target,
        path: filePath,
        temp,
        label,
        manifest,
        singleDb: analysis.multiDb ? null : manifest.databases[0] && manifest.databases[0].name,
        at: Date.now(),
      });
      res.json({ success: true, uploadId, manifest, superAdmin: isSuperAdmin(req), masterConfirmText: MASTER_CONFIRM });
    } catch (err) {
      if (temp && filePath) fs.rm(filePath, { force: true }, () => {});
      console.error("Analyse failed:", err);
      fail(res, 400, err.message || "The file could not be read.");
    }
  }));
});

router.delete("/analyze/:uploadId", ...canRestore, (req, res) => {
  const p = pending.get(req.params.uploadId);
  if (p && String(p.userId) === String(req.user_id)) dropPending(req.params.uploadId);
  res.json({ success: true });
});

// ----------------------------------------------------------------------------
// Step 2: restore
//   { uploadId, items: { <db>: [itemKey, ...] }, mode, confirm, confirmText }
// ----------------------------------------------------------------------------
router.post("/restore", ...canRestore, async (req, res) => {
  const { uploadId, items, mode = "replace", confirm, confirmText, engine } = req.body || {};
  if (engine && String(engine).toLowerCase() !== "mysql") return fail(res, 400, "Only MySQL backups can be restored.");
  if (mode !== "replace" && mode !== "merge") return fail(res, 400, "Unknown restore mode.");

  const p = pending.get(uploadId);
  if (!p || String(p.userId) !== String(req.user_id)) {
    return fail(res, 404, "Check the backup file again (it expired or was not found).");
  }
  if (p.classDb !== req.current_class) return fail(res, 400, "You changed payroll class. Check the file again.");

  // Validate the selection against what the file holds.
  const selection = new Map();
  const chosen = [];
  for (const db of p.manifest.databases) {
    const keys = Array.isArray(items && items[db.name]) ? items[db.name] : [];
    const byKey = new Map(db.items.map((i) => [i.key, i]));
    const set = new Set();
    for (const k of keys) {
      const it = byKey.get(k);
      if (!it) return fail(res, 400, `The file has no "${k}" in ${db.className}.`);
      if (mode === "merge" && it.kind !== "table") continue; // merge keeps views/procedures as they are
      set.add(k);
      chosen.push({ db: db.name, ...it });
    }
    if (set.size) selection.set(db.name, set);
  }
  if (!chosen.length) return fail(res, 400, "Tick at least one table to restore.");

  const master = p.manifest.master;
  const masterRestore = chosen.some((c) => c.affectsAllClasses);
  // Merge mode leaves procedures, events and triggers as they are.
  const code = mode === "replace" ? chosen.filter((c) => c.runsCode) : [];
  if (code.length && !isSuperAdmin(req)) {
    return fail(
      res,
      403,
      "Stored procedures, scheduled events and tables with triggers are part of the payroll program. " +
        `Only a super admin can restore them. Untick: ${code.map((c) => c.name).join(", ")}.`,
    );
  }
  if (masterRestore) {
    if (!isSuperAdmin(req)) {
      return fail(res, 403, "Restoring master data changes every payroll class. Only a super admin can do this.");
    }
    if (String(confirmText || "").trim() !== MASTER_CONFIRM) {
      return fail(res, 400, `Type ${MASTER_CONFIRM} to confirm a master restore.`);
    }
  } else if (confirm !== true) {
    return fail(res, 400, "Confirm the restore first.");
  }

  const target = p.classDb;
  const names = await classNames().catch(() => ({}));
  const className = names[target] || target;
  const touchesMaster = chosen.some((c) => c.db === master);
  const affected = masterRestore ? await classDbs() : [target];

  // Close the affected classes to users. Refused if anything else is running.
  let op;
  try {
    op = maintenance.acquire({
      kind: "restore",
      label: masterRestore ? "Master restore" : `Restore of ${className}`,
      databases: [target],
      allClasses: masterRestore,
      blockUsers: true,
      by: userOf(req),
    });
  } catch (err) {
    return fail(res, err.status || 409, err.message);
  }

  pending.delete(uploadId); // this file now belongs to the restore
  const sessionId = `restore_${crypto.randomUUID()}`;
  sessions.set(sessionId, {
    userId: req.user_id,
    clients: [],
    progress: { stage: "starting", percent: 2, message: "Starting restore..." },
  });
  res.json({ success: true, sessionId, masterRestore });

  const user = userOf(req);
  const summary = {
    filename: p.label,
    database: target,
    class_name: className,
    mode,
    masterRestore,
    codeRestored: code.map((c) => c.name),
    items: chosen.map((c) => `${c.db === target ? "" : c.className + ": "}${c.name}`),
    userId: user.id,
    userName: user.name,
  };
  let safety = null;

  (async () => {
    const say = (stage, percent, message) => broadcast(sessionId, { stage, percent, message });
    try {
      say("waiting", 5, "Waiting for running database work to finish...");
      await waitForQuiet(affected, (n) =>
        say("waiting", 5, `Waiting for ${n} running database task(s) to finish...`),
      );

      say("backup", 10, "Taking a safety backup of the current data...");
      try {
        safety = await createBackup({
          classDb: target,
          className,
          includeMaster: touchesMaster,
          compression: true,
          purpose: "pre-restore",
          user,
        });
      } catch (e) {
        throw new Error("The safety backup failed, so nothing was restored. " + e.message);
      }

      // Session tokens live in the users table: keep people logged in.
      let savedTokens = [];
      const usersRestored = touchesMaster && selection.get(master) && selection.get(master).has("table:users");
      if (usersRestored) {
        try {
          const [rows] = await pool.query(
            `SELECT user_id, token FROM \`${master}\`.users WHERE token IS NOT NULL`,
          );
          savedTokens = rows;
        } catch (e) {
          if (e.code !== "ER_BAD_FIELD_ERROR") throw e; // no token column: nothing to keep
        }
      }

      say("restoring", 30, "Restoring...");
      const fileBytes = fs.statSync(p.path).size || 1;
      let read = 0;
      let lastPct = 30;
      await withCredentials(
        (cred) =>
          new Promise((resolve, reject) => {
            let settled = false;
            const done = (e) => {
              if (settled) return;
              settled = true;
              e ? reject(e) : resolve();
            };
            const proc = spawnTool("mysql", cred, ["--binary-mode", target]);
            const errText = tailCollector(proc.stderr);
            proc.stdin.on("error", () => {}); // mysql stopped early: reported by exit code
            proc.on("error", (e) =>
              done(
                new Error(
                  e.code === "ENOENT"
                    ? "The mysql client was not found. Install the MySQL client tools or set MYSQL_BIN_DIR."
                    : "Could not start mysql: " + e.message,
                ),
              ),
            );
            proc.on("close", (code) =>
              code === 0 ? done() : done(new Error(errText() || `mysql stopped (exit ${code}).`)),
            );
            const { stream } = openDump(p.path, (n) => {
              read += n;
              const pct = Math.min(95, 30 + Math.round((read / fileBytes) * 65));
              if (pct > lastPct) {
                lastPct = pct;
                say("restoring", pct, `Restoring... ${pct}%`);
              }
            });
            pipeline(
              stream,
              createRestoreFilter({ selection, defaultDb: p.singleDb, mode }),
              proc.stdin,
              (e) => {
                if (e && e.code !== "EPIPE") done(new Error("Reading the backup failed: " + e.message));
              },
            );
          }),
      );

      for (const row of savedTokens) {
        await pool
          .query(`UPDATE \`${master}\`.users SET token = ? WHERE user_id = ?`, [row.token, row.user_id])
          .catch(() => {});
      }
      if (touchesMaster) clearCache();

      addHistory({ ...summary, status: "Success", error: null, preRestoreBackup: safety.filename });
      say("complete", 100, "Restore completed successfully.");
    } catch (err) {
      console.error("Restore failed:", err);
      const hint = safety
        ? ` The data from just before the restore is in ${safety.filename}; restore it from the server backups to go back.`
        : "";
      addHistory({
        ...summary,
        status: "Failed",
        error: err.message,
        preRestoreBackup: safety ? safety.filename : null,
      });
      say("failed", 100, `Restore failed: ${err.message}${hint}`);
    } finally {
      maintenance.release(op.id);
      if (p.temp) setTimeout(() => fs.rm(p.path, { force: true }, () => {}), 2000);
      closeSession(sessionId);
    }
  })();
});

// ----------------------------------------------------------------------------
// History
// ----------------------------------------------------------------------------
router.get("/history", ...canRestore, async (req, res) => {
  const names = await classNames().catch(() => ({}));
  res.json({
    history: loadHistory().filter((h) => h.database === req.current_class),
    database: req.current_class,
    class_name: names[req.current_class] || req.current_class,
  });
});

router.get("/stats", ...canRestore, (req, res) => {
  const history = loadHistory().filter((h) => h.database === req.current_class);
  res.json({
    successful: history.filter((h) => h.status === "Success").length,
    failed: history.filter((h) => h.status === "Failed").length,
    lastRestore: history.length ? history[history.length - 1].date : null,
    database: req.current_class,
  });
});

router.delete("/restore/:id", ...canRestore, (req, res) => {
  const list = loadHistory();
  const key = decodeURIComponent(req.params.id);
  const i = list.findIndex(
    (h) => h.database === req.current_class && (String(h.id) === key || h.filename === key),
  );
  if (i === -1) return fail(res, 404, "Entry not found");
  list.splice(i, 1);
  saveHistory(list);
  res.json({ success: true, message: "Restore entry deleted" });
});

module.exports = router;
