// ============================================================================
// services/backup/mysqlCli.js
//
// Running mysqldump and mysql without putting the password on the command
// line (where any process listing shows it): credentials go in a temporary
// option file passed with --defaults-extra-file, deleted afterwards.
//
// Finding the tools. They run on the server, not on the computer the backup
// was started from. Searched in this order, first match wins:
//   1. MYSQL_BIN_DIR in .env, when set (then only there, so a wrong
//      setting is reported instead of silently ignored)
//   2. the PATH
//   3. the database server's own folder (SELECT @@basedir), which is the
//      exact matching version when MySQL runs on the same machine
//   4. the usual install folders: MySQL Server, MariaDB, MySQL Workbench,
//      XAMPP, WAMP, Laragon (Windows); /usr/local/mysql/bin and similar
// MariaDB's mariadb-dump / mariadb are accepted for mysqldump / mysql.
// A tool that is found is remembered; a miss is searched again after a
// minute, so installing the tools needs no restart.
// ============================================================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const dbConfig = require("../../config/db-config");

const ALIASES = { mysqldump: ["mysqldump", "mariadb-dump"], mysql: ["mysql", "mariadb"] };
const MISS_RETRY_MS = 60 * 1000;
const found = new Map(); // tool → absolute path
const missedAt = new Map(); // tool → time of the last failed search

function exeNames(tool, platform = process.platform) {
  return (ALIASES[tool] || [tool]).map((n) => (platform === "win32" ? `${n}.exe` : n));
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function unquote(dir) {
  return String(dir || "").trim().replace(/^"(.*)"$/, "$1");
}

/** parent\<name starting with prefix>\suffix, newest version first. */
function versionDirs(parent, prefix, suffix = "") {
  try {
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.toLowerCase().startsWith(prefix.toLowerCase()))
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((n) => path.join(parent, n, suffix));
  } catch {
    return [];
  }
}

/** The usual places MySQL / MariaDB client tools are installed. */
function commonDirs(platform = process.platform, env = process.env) {
  if (platform !== "win32") {
    return ["/usr/local/mysql/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  }
  const programFiles = [
    ...new Set(
      [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"], "C:\\Program Files", "C:\\Program Files (x86)"].filter(
        Boolean,
      ),
    ),
  ];
  const drive = (env.SystemDrive || "C:") + "\\";
  const dirs = [];
  for (const pf of programFiles) {
    dirs.push(...versionDirs(path.join(pf, "MySQL"), "MySQL Server", "bin"));
    dirs.push(...versionDirs(pf, "MariaDB", "bin"));
  }
  dirs.push(path.join(drive, "xampp", "mysql", "bin"));
  for (const wamp of ["wamp64", "wamp"]) {
    dirs.push(...versionDirs(path.join(drive, wamp, "bin", "mysql"), "mysql", "bin"));
    dirs.push(...versionDirs(path.join(drive, wamp, "bin", "mariadb"), "mariadb", "bin"));
  }
  dirs.push(...versionDirs(path.join(drive, "laragon", "bin", "mysql"), "", "bin"));
  for (const pf of programFiles) dirs.push(...versionDirs(path.join(pf, "MySQL"), "MySQL Workbench"));
  return dirs;
}

/** <basedir>/bin of the database server we are connected to. */
async function serverBinDir() {
  try {
    const pool = require("../../config/db");
    const [rows] = await pool.query("SELECT @@basedir AS d");
    const d = rows && rows[0] && rows[0].d;
    return d ? [path.join(String(d), "bin")] : [];
  } catch {
    return [];
  }
}

/** Absolute path of mysqldump / mysql on this server, or null. */
async function locate(tool) {
  if (found.has(tool)) return found.get(tool);
  const last = missedAt.get(tool);
  if (last && Date.now() - last < MISS_RETRY_MS) return null;

  const envDir = unquote(process.env.MYSQL_BIN_DIR);
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).map(unquote).filter(Boolean);
  const groups = envDir ? [[envDir]] : [pathDirs, await serverBinDir(), commonDirs()];
  for (const dirs of groups) {
    for (const dir of dirs) {
      for (const name of exeNames(tool)) {
        const p = path.join(dir, name);
        if (isFile(p)) {
          found.set(tool, p);
          missedAt.delete(tool);
          if (!envDir && !pathDirs.includes(dir)) console.log(`🔧 Using ${p} (not on the PATH)`);
          return p;
        }
      }
    }
  }
  missedAt.set(tool, Date.now());
  return null;
}

/** What to run: the located tool, else the bare name (the OS searches the PATH). */
function bin(name) {
  if (found.has(name)) return found.get(name);
  const dir = unquote(process.env.MYSQL_BIN_DIR);
  if (!dir) return name;
  return path.join(dir, exeNames(name)[0]);
}

/** The error to show when a tool cannot be started because it is missing. */
function notFoundMessage(tool) {
  const exe = exeNames(tool)[0];
  const dir = unquote(process.env.MYSQL_BIN_DIR);
  if (dir) {
    return `${tool} was not found in MYSQL_BIN_DIR (${dir}). Set MYSQL_BIN_DIR in the server's .env to the folder that holds ${exe}.`;
  }
  return (
    `${tool} was not found on the server (searched the PATH, the database server's folder and the usual ` +
    `MySQL, MariaDB, XAMPP and WAMP folders). Install the MySQL client tools on the server, or set ` +
    `MYSQL_BIN_DIR in the server's .env to the folder that holds ${exe}.`
  );
}

function optionValue(v) {
  return '"' + String(v == null ? "" : v).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/** Write a [client] option file, call fn(filePath), always delete it. */
async function withCredentials(fn) {
  await Promise.all([locate("mysqldump"), locate("mysql")]);
  const config = await dbConfig.getConfig();
  const file = path.join(os.tmpdir(), `hicad-${crypto.randomBytes(8).toString("hex")}.cnf`);
  const body =
    "[client]\n" +
    `user=${optionValue(config.user)}\n` +
    `password=${optionValue(config.password)}\n` +
    `host=${optionValue(config.host || "localhost")}\n` +
    `port=${Number(config.port) || 3306}\n`;
  fs.writeFileSync(file, body, { mode: 0o600 });
  try {
    return await fn(file, config);
  } finally {
    fs.rm(file, { force: true }, () => {});
  }
}

/**
 * Spawn a MySQL tool. args must not include credentials; the option file is
 * added first (mysql requires --defaults-extra-file to be the first option).
 * Use inside withCredentials, which finds the tools first.
 */
function spawnTool(tool, credFile, args) {
  return spawn(bin(tool), [`--defaults-extra-file=${credFile}`, ...args], {
    shell: false,
    windowsHide: true,
  });
}

/** Keep the last ~4 KB of a stream's text (for error messages). */
function tailCollector(stream) {
  let tail = "";
  stream.on("data", (d) => {
    tail = (tail + d.toString()).slice(-4096);
  });
  return () => tail.trim();
}

module.exports = {
  withCredentials,
  spawnTool,
  tailCollector,
  bin,
  locate,
  notFoundMessage,
  _commonDirs: commonDirs, // for tests
};
