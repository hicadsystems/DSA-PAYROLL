// ============================================================================
// routes/utilities/backup-db.js   (mounted at /api/backup-db)
//
// Database Backup page.
//   - Needs the "Database Backup" menu (or a backup super admin role).
//   - One backup or restore at a time (lib/maintenance.js). Backups read a
//     snapshot and lock nothing, so people keep working.
//   - A class backup also holds the master database from the same moment.
//   - Download/delete only reach this class's own backup files.
//   - Schedules are kept in backups/schedules.json, so a restart keeps them,
//     and each class has its own.
//   - Manual backups run as background jobs the page polls; downloads use
//     single-use links streamed straight to disk.
// ============================================================================

const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const express = require("express");
const cron = require("node-cron");
const mysql = require("mysql2/promise");
const verifyToken = require("../../middware/authentication");
const { requireMenu } = require("../../middware/backupAuth");
const maintenance = require("../../lib/maintenance");
const dbConfig = require("../../config/db-config");
const pool = require("../../config/db");
const {
  LOCAL_DIR,
  BACKUP_TYPES,
  createBackup,
  listBackups,
  resolveBackupFile,
  classNames,
} = require("../../services/backup/backupRunner");

const router = express.Router();
const canBackup = [verifyToken, requireMenu("database-backup")];

async function classOf(req) {
  const names = await classNames();
  const db = req.current_class;
  return { db, name: names[db] || db };
}

function userOf(req) {
  return { id: req.user_id, name: req.user_fullname || req.user_id };
}

function sendError(res, err, fallback) {
  const status = err && err.status ? err.status : 500;
  if (status >= 500) console.error(fallback, err);
  res.status(status).json({ success: false, error: (err && err.message) || fallback });
}

// ----------------------------------------------------------------------------
// Scheduled backups
// ----------------------------------------------------------------------------
const SCHEDULE_FILE = path.join(LOCAL_DIR, "schedules.json");
const CRON = {
  hourly: "0 * * * *",
  daily: "0 0 * * *",
  weekly: "0 0 * * 0",
  monthly: "0 0 1 * *",
};
const jobs = new Map(); // "db|schedule" → cron task

function loadSchedules() {
  try {
    const list = JSON.parse(fs.readFileSync(SCHEDULE_FILE, "utf8"));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveSchedules(list) {
  fs.writeFileSync(SCHEDULE_FILE, JSON.stringify(list, null, 2));
}

function startJob(s) {
  const key = `${s.db}|${s.schedule}`;
  if (jobs.has(key)) jobs.get(key).stop();
  const task = cron.schedule(CRON[s.schedule], async () => {
    let op;
    try {
      op = await maintenance.waitAndAcquire({
        kind: "backup",
        label: `Scheduled backup of ${s.className}`,
        by: { id: "scheduler", name: "Scheduler" },
      });
      const r = await createBackup({
        classDb: s.db,
        className: s.className,
        backupType: s.backupType,
        compression: s.compression,
        storage: s.storage,
        purpose: "scheduled",
        user: { id: "scheduler", name: `Scheduled (${s.createdBy || "?"})` },
      });
      console.log(`✅ Scheduled ${s.schedule} backup of ${s.className}: ${r.filename}`);
    } catch (err) {
      console.error(`❌ Scheduled ${s.schedule} backup of ${s.className} failed:`, err.message);
    } finally {
      if (op) maintenance.release(op.id);
    }
  });
  jobs.set(key, task);
}

for (const s of loadSchedules()) {
  if (CRON[s.schedule]) startJob(s);
}

// ----------------------------------------------------------------------------
// Routes
// ----------------------------------------------------------------------------
router.get("/database", ...canBackup, async (req, res) => {
  try {
    const cls = await classOf(req);
    res.json({
      database: cls.db,
      class_name: cls.name,
      primary_class: req.primary_class,
      master: pool.getMasterDb(),
      user_info: { user_id: req.user_id, full_name: req.user_fullname, role: req.user_role },
    });
  } catch (err) {
    sendError(res, err, "Could not read the payroll class.");
  }
});

// ----------------------------------------------------------------------------
// Manual backups run in the background: the request returns a job id at once
// and the page polls it, so a long backup is never cut off by a proxy
// timeout (Cloudflare drops requests that wait more than ~100 s).
// ----------------------------------------------------------------------------
const JOB_TTL_MS = 60 * 60 * 1000;
const backupJobs = new Map(); // jobId → job

setInterval(() => {
  for (const [id, j] of backupJobs) {
    if (j.finishedAt && Date.now() - j.finishedAt > JOB_TTL_MS) backupJobs.delete(id);
  }
}, 10 * 60 * 1000).unref();

function jobView(j) {
  return {
    jobId: j.id,
    status: j.status, // running | done | failed
    class_name: j.className,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    bytes: j.bytes,
    filename: j.filename,
    size: j.size,
    databases: j.databases,
    error: j.error,
  };
}

/* POST /backup/mysql   { backupType, compression, storage }  →  { jobId } */
router.post("/backup/mysql", ...canBackup, async (req, res) => {
  const { backupType = "full", compression = false, storage = "local" } = req.body || {};
  if (!BACKUP_TYPES.has(backupType)) {
    return res.status(400).json({ success: false, error: "Unknown backup type." });
  }
  let op;
  try {
    const cls = await classOf(req);
    op = maintenance.acquire({ kind: "backup", label: `Backup of ${cls.name}`, by: userOf(req) });
    const job = {
      id: crypto.randomUUID(),
      userId: String(req.user_id),
      classDb: cls.db,
      className: cls.name,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      bytes: 0,
      filename: null,
      size: null,
      databases: null,
      error: null,
    };
    backupJobs.set(job.id, job);
    res.json({ success: true, ...jobView(job) });

    const lock = op;
    op = null; // released by the job below
    createBackup({
      classDb: cls.db,
      className: cls.name,
      backupType,
      compression: compression === true || compression === "true",
      storage: storage === "cloud" ? "cloud" : "local",
      purpose: "manual",
      user: userOf(req),
      onProgress: (n) => (job.bytes = n),
    })
      .then((r) => {
        Object.assign(job, { status: "done", filename: r.filename, size: r.size, databases: r.databases });
      })
      .catch((err) => {
        console.error("Backup failed:", err.message);
        Object.assign(job, { status: "failed", error: err.message || "Backup failed." });
      })
      .finally(() => {
        job.finishedAt = Date.now();
        maintenance.release(lock.id);
      });
  } catch (err) {
    if (op) maintenance.release(op.id);
    sendError(res, err, "Backup failed.");
  }
});

/* GET /backup/job/:id   progress of one of my backups */
router.get("/backup/job/:id", ...canBackup, (req, res) => {
  const j = backupJobs.get(req.params.id);
  if (!j || j.userId !== String(req.user_id) || j.classDb !== req.current_class) {
    return res.status(404).json({ success: false, error: "Backup not found." });
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ success: true, ...jobView(j) });
});

/* GET /backup/jobs   my backups of this class still running (to resume the page) */
router.get("/backup/jobs", ...canBackup, (req, res) => {
  const mine = [...backupJobs.values()].filter(
    (j) => j.userId === String(req.user_id) && j.classDb === req.current_class && j.status === "running",
  );
  res.setHeader("Cache-Control", "no-store");
  res.json({ jobs: mine.map(jobView) });
});

/* POST /backup/schedule   { schedule, backupType, compression, storage } */
router.post("/backup/schedule", ...canBackup, async (req, res) => {
  try {
    const { schedule, backupType = "full", compression = false, storage = "local" } = req.body || {};
    if (!CRON[schedule]) {
      return res.status(400).json({ success: false, error: "Choose hourly, daily, weekly or monthly." });
    }
    if (!BACKUP_TYPES.has(backupType)) {
      return res.status(400).json({ success: false, error: "Unknown backup type." });
    }
    const cls = await classOf(req);
    const entry = {
      db: cls.db,
      className: cls.name,
      schedule,
      backupType,
      compression: compression === true || compression === "true",
      storage: storage === "cloud" ? "cloud" : "local",
      createdBy: req.user_fullname || req.user_id,
      createdAt: new Date().toISOString(),
    };
    const list = loadSchedules().filter((s) => !(s.db === cls.db && s.schedule === schedule));
    list.push(entry);
    saveSchedules(list);
    startJob(entry);
    res.json({
      success: true,
      message: `Backup scheduled (${schedule}) for ${cls.name}`,
      class_name: cls.name,
      schedules: list.filter((s) => s.db === cls.db),
    });
  } catch (err) {
    sendError(res, err, "Could not save the schedule.");
  }
});

router.get("/backup/schedules", ...canBackup, (req, res) => {
  res.json({ schedules: loadSchedules().filter((s) => s.db === req.current_class) });
});

router.delete("/backup/schedule/:schedule", ...canBackup, (req, res) => {
  try {
    const { schedule } = req.params;
    const key = `${req.current_class}|${schedule}`;
    if (jobs.has(key)) {
      jobs.get(key).stop();
      jobs.delete(key);
    }
    const list = loadSchedules().filter((s) => !(s.db === req.current_class && s.schedule === schedule));
    saveSchedules(list);
    res.json({ success: true, schedules: list.filter((s) => s.db === req.current_class) });
  } catch (err) {
    sendError(res, err, "Could not remove the schedule.");
  }
});

router.get("/backups", ...canBackup, async (req, res) => {
  try {
    const cls = await classOf(req);
    res.json({ backups: listBackups(cls.db, cls.name), database: cls.db, class_name: cls.name });
  } catch (err) {
    sendError(res, err, "Could not list backups.");
  }
});

router.get("/backup/stats", ...canBackup, async (req, res) => {
  try {
    const cls = await classOf(req);
    const files = listBackups(cls.db, cls.name);
    res.json({
      successfulBackups: files.length,
      totalStorage: files.reduce((s, f) => s + f.size, 0),
      lastBackup: files.length ? files[0].modified : null,
      database: cls.db,
      class_name: cls.name,
    });
  } catch (err) {
    sendError(res, err, "Could not read backup statistics.");
  }
});

// ----------------------------------------------------------------------------
// Downloads. The page asks for a single-use link and lets the browser save
// the file itself, streamed to disk: nothing is held in memory, and the
// file never passes through the export job queue.
// ----------------------------------------------------------------------------
const LINK_TTL_MS = 2 * 60 * 1000;
const downloadLinks = new Map(); // ticket → { file, expires }

/* POST /backup/download-link/:filename  →  { url } */
router.post("/backup/download-link/:filename", ...canBackup, async (req, res) => {
  try {
    const cls = await classOf(req);
    const file = resolveBackupFile(req.params.filename, cls.db, cls.name);
    if (!file) return res.status(404).json({ success: false, error: "File not found" });
    for (const [t, l] of downloadLinks) if (l.expires < Date.now()) downloadLinks.delete(t);
    const ticket = crypto.randomBytes(24).toString("hex");
    downloadLinks.set(ticket, { file, expires: Date.now() + LINK_TTL_MS });
    res.json({ success: true, url: `${req.baseUrl}/backup/file/${ticket}` });
  } catch (err) {
    sendError(res, err, "Download failed.");
  }
});

/* GET /backup/file/:ticket   the link above; works once */
router.get("/backup/file/:ticket", (req, res) => {
  const link = downloadLinks.get(req.params.ticket);
  downloadLinks.delete(req.params.ticket);
  if (!link || link.expires < Date.now() || !fs.existsSync(link.file)) {
    return res.status(404).send("This download link has expired. Start the download again from the Backup page.");
  }
  res.download(link.file, path.basename(link.file), (err) => {
    if (err && !res.headersSent) res.status(500).send("Download failed");
  });
});

router.get("/backup/download/:filename", ...canBackup, async (req, res) => {
  try {
    const cls = await classOf(req);
    const file = resolveBackupFile(req.params.filename, cls.db, cls.name);
    if (!file) return res.status(404).json({ success: false, error: "File not found" });
    res.download(file, path.basename(file), (err) => {
      if (err && !res.headersSent) res.status(500).json({ success: false, error: "Download failed" });
    });
  } catch (err) {
    sendError(res, err, "Download failed.");
  }
});

router.delete("/backup/:filename", ...canBackup, async (req, res) => {
  try {
    const cls = await classOf(req);
    const file = resolveBackupFile(req.params.filename, cls.db, cls.name);
    if (!file) return res.status(404).json({ success: false, error: "File not found" });
    fs.unlinkSync(file);
    res.json({ success: true, message: "Backup deleted successfully" });
  } catch (err) {
    sendError(res, err, "Delete failed.");
  }
});

router.get("/health", verifyToken, async (req, res) => {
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
    res.json({ status: "disconnected", engine: "mysql", error: err.message });
  } finally {
    if (connection) await connection.end().catch(() => {});
  }
});

module.exports = router;
