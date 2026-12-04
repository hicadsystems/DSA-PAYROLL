// ============================================================================
// services/backup/mysqlCli.js
//
// Running mysqldump and mysql without putting the password on the command
// line (where any process listing shows it): credentials go in a temporary
// option file passed with --defaults-extra-file, deleted afterwards.
//
// Set MYSQL_BIN_DIR in .env if mysqldump/mysql are not on the PATH.
// ============================================================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const dbConfig = require("../../config/db-config");

function bin(name) {
  const dir = process.env.MYSQL_BIN_DIR;
  if (!dir) return name;
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  return path.join(dir, exe);
}

function optionValue(v) {
  return '"' + String(v == null ? "" : v).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/** Write a [client] option file, call fn(filePath), always delete it. */
async function withCredentials(fn) {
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

module.exports = { withCredentials, spawnTool, tailCollector, bin };
