// config/db-config.js (REPLACES your existing db-config.js)
const path = require("path");
const dotenv = require("dotenv");

const envFile =
  process.env.NODE_ENV === "production" ? ".env.production" : ".env.local";
dotenv.config({ path: path.resolve(__dirname, envFile) });

// ==========================================
// AUTO-DETECT DATABASE TYPE
// ==========================================

// How long one connection test may take. The pool itself waits 60 s, so a
// database that is slow to answer must not be written off after a few seconds.
const PROBE_TIMEOUT_MS = 20000;
// At start-up, keep trying this long before giving up (the database may still
// be starting after a reboot, or briefly unreachable).
const STARTUP_WAIT_MS = parseInt(process.env.DB_STARTUP_WAIT_MS) || 120000;
const RETRY_PAUSE_MS = 5000;
// A connection on the same computer or local network takes well under this.
const SLOW_CONNECT_S = 3;

let warnedSlow = false;

/** Say once what usually makes MySQL slow to answer, and what to do about it. */
function warnSlowConnect(host, secs) {
  if (warnedSlow) return;
  warnedSlow = true;
  const h = String(host || "localhost").toLowerCase();
  const local = h === "localhost" || h === "127.0.0.1" || h === "::1";
  console.warn(
    (secs != null
      ? `⚠️  MySQL took ${secs.toFixed(1)} s to accept the connection.`
      : `⚠️  MySQL did not answer within ${PROBE_TIMEOUT_MS / 1000} s.`) +
      (local
        ? " Check that the MySQL service is running and not overloaded."
        : ` If MySQL runs on this computer, set MYSQL_HOST=127.0.0.1. Otherwise check that ${host} is on and reachable.` +
          " A slow answer on a local network usually means MySQL is looking up the client's name in DNS (skip-name-resolve in my.ini turns that off)."),
  );
}

async function detectAvailableDatabase() {
  const mysqlConfig = {
    host: process.env.MYSQL_HOST || "localhost",
    port: parseInt(process.env.MYSQL_PORT) || 3306,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
  };

  const mssqlConfig = {
    host: process.env.MSSQL_HOST || "localhost",
    port: parseInt(process.env.MSSQL_PORT) || 1433,
    user: process.env.MSSQL_USER,
    password: process.env.MSSQL_PASSWORD,
  };

  const available = {
    mysql: false,
    mssql: false,
    // false when neither database has a user and password set: nothing to wait for
    configured: !!(mysqlConfig.user && mysqlConfig.password) || !!(mssqlConfig.user && mssqlConfig.password),
  };

  // Test MySQL
  if (mysqlConfig.user && mysqlConfig.password) {
    const started = Date.now();
    try {
      const mysql = require("mysql2/promise");
      const connection = await mysql.createConnection({
        host: mysqlConfig.host,
        port: mysqlConfig.port,
        user: mysqlConfig.user,
        password: mysqlConfig.password,
        connectTimeout: PROBE_TIMEOUT_MS,
      });
      await connection.query("SELECT 1");
      await connection.end();
      available.mysql = true;
      const secs = (Date.now() - started) / 1000;
      console.log(`✅ MySQL is available (answered in ${secs.toFixed(1)} s)`);
      if (secs > SLOW_CONNECT_S) warnSlowConnect(mysqlConfig.host, secs);
    } catch (error) {
      console.log(`❌ MySQL not available at ${mysqlConfig.host}:${mysqlConfig.port}: ${error.message}`);
      if (error.code === "ETIMEDOUT") warnSlowConnect(mysqlConfig.host, null);
    }
  }

  // Test MSSQL
  if (mssqlConfig.user && mssqlConfig.password) {
    try {
      const mssql = require("mssql");
      const pool = await mssql.connect({
        server: mssqlConfig.host,
        port: mssqlConfig.port,
        user: mssqlConfig.user,
        password: mssqlConfig.password,
        options: {
          encrypt: true,
          trustServerCertificate: true,
          connectTimeout: 5000,
        },
      });
      await pool.request().query("SELECT 1");
      await pool.close();
      available.mssql = true;
      console.log("✅ MSSQL is available");
    } catch (error) {
      console.log("❌ MSSQL not available:", error.message);
    }
  }

  return available;
}

// ==========================================
// DETERMINE WHICH DB TO USE
// ==========================================

async function selectDatabase() {
  // Manual override from environment
  const manualType = process.env.DB_TYPE?.toLowerCase();

  if (manualType === "mysql" || manualType === "mssql") {
    console.log(
      `🎯 Using manually specified database: ${manualType.toUpperCase()}`,
    );
    return manualType;
  }

  // Auto-detect. Retry for a while instead of failing on the first miss.
  console.log("🔍 Auto-detecting available databases...");
  const started = Date.now();
  let available;
  for (let attempt = 1; ; attempt++) {
    available = await detectAvailableDatabase();
    if (available.mysql || available.mssql || !available.configured) break;
    const left = STARTUP_WAIT_MS - (Date.now() - started);
    if (left <= 0) break;
    const pause = Math.min(RETRY_PAUSE_MS, left);
    console.log(`⏳ No database answered yet (attempt ${attempt}); trying again in ${Math.ceil(pause / 1000)} s...`);
    await new Promise((resolve) => setTimeout(resolve, pause));
  }

  // Prefer MySQL if both available (you can change this preference)
  if (available.mysql && available.mssql) {
    console.log("⚡ Both databases available, preferring MySQL");
    return "mysql";
  }

  if (available.mysql) {
    console.log("📊 Using MySQL");
    return "mysql";
  }

  if (available.mssql) {
    console.log("📊 Using MSSQL");
    return "mssql";
  }

  throw new Error(
    available.configured
      ? `❌ No database answered within ${Math.round(STARTUP_WAIT_MS / 1000)} s. Check that it is running and that the host and port in the env file are right.`
      : "❌ No database is available! Please check your configuration.",
  );
}

// ==========================================
// BUILD CONFIG (Same format as your original!)
// ==========================================

async function buildConfig() {
  const dbType = await selectDatabase();

  if (dbType === "mysql") {
    // Map MYSQL_* env vars to DB_* format
    process.env.DB_USER = process.env.MYSQL_USER;
    process.env.DB_PASSWORD = process.env.MYSQL_PASSWORD;
    process.env.DB_HOST = process.env.MYSQL_HOST;
    process.env.DB_PORT = process.env.MYSQL_PORT;
    process.env.DB_TYPE = "mysql";

    // Map database names
    process.env.DB_OFFICERS = process.env.MYSQL_DB_OFFICERS;
    process.env.DB_WOFFICERS = process.env.MYSQL_DB_WOFFICERS;
  } else {
    // Map MSSQL_* env vars to DB_* format
    process.env.DB_USER = process.env.MSSQL_USER;
    process.env.DB_PASSWORD = process.env.MSSQL_PASSWORD;
    process.env.DB_HOST = process.env.MSSQL_HOST;
    process.env.DB_PORT = process.env.MSSQL_PORT;
    process.env.DB_TYPE = "mssql";

    // Map database names
    process.env.DB_OFFICERS = process.env.MSSQL_DB_OFFICERS;
    process.env.DB_WOFFICERS = process.env.MSSQL_DB_WOFFICERS;
  }

  // Return config in YOUR EXACT format!
  return {
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    host: process.env.DB_HOST || "localhost",
    port: process.env.DB_PORT ? parseInt(process.env.DB_PORT) : 3306,

    // Database type: 'mysql' or 'mssql'
    type: process.env.DB_TYPE || "mysql",

    // Payroll class to database mapping (YOUR FORMAT!)
    databases: {
      Military: process.env.DB_OFFICERS,
      Civilian: process.env.DB_WOFFICERS,
    },
  };
}

// ==========================================
// INITIALIZE AND EXPORT
// ==========================================

let configPromise;
let cachedConfig;

function getConfig() {
  if (cachedConfig) {
    return Promise.resolve(cachedConfig);
  }

  if (!configPromise) {
    configPromise = buildConfig().then((config) => {
      cachedConfig = config;
      return config;
    });
  }

  return configPromise;
}

// For synchronous access (after initialization)
function getConfigSync() {
  if (!cachedConfig) {
    throw new Error("Config not initialized! Call await getConfig() first.");
  }
  return cachedConfig;
}

module.exports = { getConfig, getConfigSync, detectAvailableDatabase };
