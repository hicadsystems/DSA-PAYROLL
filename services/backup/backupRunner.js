// ============================================================================
// services/backup/backupRunner.js
//
// Making backup files, shared by the Backup page, scheduled backups and the
// safety backup taken before every restore.
//
// - One consistent snapshot (--single-transaction): nothing is locked, so
//   people keep working while it runs (InnoDB tables).
// - Stored procedures, functions, triggers and events are included.
// - A class backup also holds the master database (personnel, users, roles,
//   lookups) from the same moment, so the two can be restored together.
// - The file starts with a "-- HICAD-BACKUP {...}" line saying what it holds.
// - Written to a temporary name and only renamed when mysqldump finished
//   cleanly, so a failed backup never looks like a good one.
// ============================================================================

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const pool = require("../../config/db");
const { withCredentials, spawnTool, tailCollector } = require("./mysqlCli");
const { writeHeader } = require("./dumpFormat");

const LOCAL_DIR = path.resolve(process.cwd(), "backups");
const CLOUD_DIR = path.resolve(process.cwd(), "cloud_backups");
for (const d of [LOCAL_DIR, CLOUD_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

const BACKUP_TYPES = new Set(["full", "structure", "data"]);

function safeName(s) {
  return (
    String(s || "backup")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[-.]+|-+$/g, "") || "backup"
  );
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/** File name prefixes that belong to a class (new and older naming). */
function classPrefixes(classDb, className) {
  return [...new Set([`${safeName(className)}_`, `${className}_`, `${classDb}_`])];
}

/**
 * Run mysqldump into a file.
 *   classDb, className   the class being backed up
 *   includeMaster        add the master database (default true)
 *   backupType           full | structure | data
 *   compression          gzip the file
 *   storage              local | cloud (folder)
 *   purpose              manual | scheduled | pre-restore
 *   user                 { id, name } for the file header
 *   onProgress(bytes)    called as the dump is written (uncompressed bytes)
 * Resolves { path, filename, size, databases }.
 */
async function createBackup({
  classDb,
  className,
  includeMaster = true,
  backupType = "full",
  compression = false,
  storage = "local",
  purpose = "manual",
  user = null,
  onProgress = null,
}) {
  if (!classDb) throw new Error("No payroll class selected.");
  if (!BACKUP_TYPES.has(backupType)) throw new Error("Unknown backup type.");

  const master = pool.getMasterDb();
  const databases = [classDb];
  if (includeMaster && master && master !== classDb) databases.push(master);

  const tag = purpose === "pre-restore" ? "pre-restore" : backupType;
  const filename = `${safeName(className || classDb)}_${tag}_${timestamp()}.sql${compression ? ".gz" : ""}`;
  const dir = storage === "cloud" ? CLOUD_DIR : LOCAL_DIR;
  const finalPath = path.join(dir, filename);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${Date.now()}-${filename}`);

  const typeArgs =
    backupType === "structure"
      ? ["--no-data", "--routines", "--triggers", "--events"]
      : backupType === "data"
        ? ["--no-create-info", "--skip-triggers"]
        : ["--routines", "--triggers", "--events"];
  const args = ["--single-transaction", "--quick", ...typeArgs, "--databases", ...databases];

  const header = writeHeader({
    class: classDb,
    className: className || classDb,
    master,
    databases,
    type: backupType,
    purpose,
    createdAt: new Date().toISOString(),
    createdBy: user && user.name ? user.name : null,
  });

  try {
    await withCredentials(
      (cred) =>
        new Promise((resolve, reject) => {
          let settled = false;
          const done = (err) => {
            if (settled) return;
            settled = true;
            err ? reject(err) : resolve();
          };

          const out = fs.createWriteStream(tmpPath);
          const gzip = compression ? zlib.createGzip() : null;
          const sink = gzip || out;
          if (gzip) gzip.pipe(out);
          sink.write(header);

          const proc = spawnTool("mysqldump", cred, args);
          const errText = tailCollector(proc.stderr);
          let tail = Buffer.alloc(0);
          let dumped = 0;
          let lastReport = 0;
          proc.stdout.on("data", (c) => {
            tail = Buffer.concat([tail, c]).subarray(-256);
            dumped += c.length;
            if (onProgress && Date.now() - lastReport > 1000) {
              lastReport = Date.now();
              onProgress(dumped);
            }
          });
          proc.stdout.pipe(sink);

          let exitCode;
          let written = false;
          const check = () => {
            if (exitCode === undefined || !written) return;
            if (exitCode !== 0) {
              return done(new Error(`mysqldump failed (exit ${exitCode}): ${errText() || "no details"}`));
            }
            if (!tail.toString("latin1").includes("-- Dump completed")) {
              return done(new Error("mysqldump stopped before the end of the backup."));
            }
            done();
          };

          proc.on("error", (e) =>
            done(
              new Error(
                e.code === "ENOENT"
                  ? "mysqldump was not found. Install the MySQL client tools or set MYSQL_BIN_DIR."
                  : "Could not start mysqldump: " + e.message,
              ),
            ),
          );
          proc.on("close", (code) => {
            exitCode = code;
            check();
          });
          out.on("error", (e) => done(new Error("Could not write the backup file: " + e.message)));
          out.on("finish", () => {
            written = true;
            check();
          });
        }),
    );
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    fs.rm(tmpPath, { force: true }, () => {});
    throw err;
  }

  return { path: finalPath, filename, size: fs.statSync(finalPath).size, databases };
}

/** Backup files of one class, newest first. */
function listBackups(classDb, className) {
  const prefixes = classPrefixes(classDb, className);
  const out = [];
  for (const [source, dir] of [
    ["local", LOCAL_DIR],
    ["cloud", CLOUD_DIR],
  ]) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (file.startsWith(".")) continue;
      if (!prefixes.some((p) => file.startsWith(p))) continue;
      const full = path.join(dir, file);
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      out.push({
        filename: file,
        size: st.size,
        created: st.birthtime,
        modified: st.mtime,
        source,
        preRestore: file.includes("_pre-restore_"),
      });
    }
  }
  return out.sort((a, b) => b.modified - a.modified);
}

/**
 * Find a backup file of this class by name. Returns its full path or null.
 * Names with path separators or "..", and other classes' files, are refused.
 */
function resolveBackupFile(filename, classDb, className) {
  if (typeof filename !== "string" || !/^[A-Za-z0-9 _.()-]+$/.test(filename)) return null;
  if (filename.includes("..") || filename.startsWith(".")) return null;
  if (!classPrefixes(classDb, className).some((p) => filename.startsWith(p))) return null;
  for (const dir of [LOCAL_DIR, CLOUD_DIR]) {
    const full = path.resolve(dir, filename);
    if (path.dirname(full) !== dir) continue;
    if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
  }
  return null;
}

/** db_name → classname from py_payrollclass (master table). */
async function classNames() {
  const [rows] = await pool.query("SELECT db_name, classname FROM py_payrollclass");
  const map = {};
  for (const r of rows) map[r.db_name] = r.classname;
  return map;
}

module.exports = {
  LOCAL_DIR,
  CLOUD_DIR,
  BACKUP_TYPES,
  safeName,
  createBackup,
  listBackups,
  resolveBackupFile,
  classNames,
};
