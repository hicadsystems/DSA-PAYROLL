// ============================================================================
// services/backup/dumpFormat.js
//
// Reading and filtering mysqldump files, line by line, as raw bytes (so
// binary column data is never re-encoded).
//
//   writeHeader(meta)          the first line of every backup this app makes:
//                              -- HICAD-BACKUP {"class":..., "databases":[...]}
//   openDump(path)             readable stream of the SQL (gunzips .gz)
//   analyzeDump(path)          what the file holds: databases, tables, views,
//                              routines, events, and anything unsafe in it
//   createRestoreFilter(opts)  Transform that passes on only the chosen parts,
//                              in "replace" or "merge" mode
//
// A dump is split into sections by mysqldump's own comment headers:
//   -- Current Database: `db`               (only with --databases)
//   -- Table structure for table `t`
//   -- Dumping data for table `t`
//   -- Temporary table|view structure for view `v` / -- Final view structure
//   -- Dumping events for database 'db'
//   -- Dumping routines for database 'db'
// Item keys used for selection: "table:<name>", "view:<name>", "routines",
// "events".
// ============================================================================

const fs = require("fs");
const zlib = require("zlib");
const { Transform, Writable, pipeline } = require("stream");

const HEADER_PREFIX = "-- HICAD-BACKUP ";

const RX = {
  currentDb: /^-- Current Database: `((?:[^`]|``)+)`\s*$/,
  table: /^-- Table structure for table `((?:[^`]|``)+)`\s*$/,
  data: /^-- Dumping data for table `((?:[^`]|``)+)`\s*$/,
  view: /^-- (?:Temporary (?:view|table) structure|Final view structure) for view `((?:[^`]|``)+)`\s*$/,
  events: /^-- Dumping events for database '((?:[^']|'')+)'\s*$/,
  routines: /^-- Dumping routines for database '((?:[^']|'')+)'\s*$/,
  headerDb: /^--\s+(?:Host:.*?\s)?Database:\s+`?([^`\s]+)`?\s*$/,
  delimiter: /^DELIMITER\s+(\S+)\s*$/i,
  versionComment: /^\/\*M?!\d+\s*/,
  use: /^USE\s+`?((?:[^`;]|``)+?)`?\s*;?\s*$/i,
};

// Statements a database dump never needs. Any of these outside a routine or
// trigger body makes the file unsafe to restore.
const FORBIDDEN = [
  [/^DROP\s+(DATABASE|SCHEMA)\b/i, "drops a whole database"],
  [/^(GRANT|REVOKE)\b/i, "changes user privileges"],
  [/^(CREATE|ALTER|DROP|RENAME)\s+USER\b/i, "changes database user accounts"],
  [/^SET\s+PASSWORD\b/i, "changes a database password"],
  [/^(INSTALL|UNINSTALL)\s+(PLUGIN|SONAME)\b/i, "installs server plugins"],
  [/^CHANGE\s+(MASTER|REPLICATION)\b/i, "changes replication settings"],
  [/^(SHUTDOWN|RESTART)\b/i, "stops the database server"],
  [/^LOAD\s+(DATA|XML)\b/i, "loads files from the server's disk"],
  [/^SET\s+(GLOBAL\b|@@GLOBAL\.(?!GTID_PURGED))/i, "changes server-wide settings"],
  [/^(SYSTEM|SOURCE)\s/i, "runs a client command"],
  [/INTO\s+(OUT|DUMP)FILE\b/i, "writes files on the server"],
  // mysqldump never writes these. In a backup they could only be there to
  // run code or change data outside the tables being restored.
  [
    /^(CALL|DO|PREPARE|EXECUTE|DEALLOCATE|HANDLER|UPDATE|DELETE|TRUNCATE|RENAME|SELECT|WITH|TABLE|VALUES|IMPORT|FLUSH|RESET|PURGE|KILL|BINLOG|XA|SIGNAL|RESIGNAL)\b/i,
    "runs a statement a backup never contains",
  ],
  [/^SET\b[^;]*\(/i, "calls a function in a SET statement"],
];

// A statement aimed at `db`.`name`: mysqldump never qualifies names, so the
// file would be reaching into a database other than the one being restored.
const ID = "(?:`(?:[^`]|``)+`|[A-Za-z0-9_$]+)";
const QUALIFIED_TARGET = new RegExp(
  "^(?:" +
    [
      "(?:INSERT|REPLACE)(?:\\s+(?:IGNORE|DELAYED|LOW_PRIORITY|HIGH_PRIORITY))*\\s+INTO",
      "DROP\\s+(?:TEMPORARY\\s+)?(?:TABLES?|VIEW|PROCEDURE|FUNCTION|TRIGGER|EVENT)(?:\\s+IF\\s+EXISTS)?",
      "CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:TEMPORARY\\s+)?TABLE(?:\\s+IF\\s+NOT\\s+EXISTS)?",
      "ALTER\\s+(?:ONLINE\\s+|IGNORE\\s+)*(?:TABLE|VIEW|EVENT|PROCEDURE|FUNCTION)",
      "LOCK\\s+TABLES?",
      "(?:CREATE|ALTER)\\b[^;]*?\\b(?:VIEW|TRIGGER|PROCEDURE|FUNCTION|EVENT)",
      "VIEW",
    ].join("|") +
    ")\\s+" + ID + "\\s*\\.\\s*[`A-Za-z0-9_$]",
  "i",
);
// INSERT/REPLACE must be followed by VALUES (or a quoted column list, then
// VALUES): INSERT ... SELECT copies data from anywhere.
const INSERT_HEAD = new RegExp(
  "^(?:INSERT|REPLACE)(?:\\s+(?:IGNORE|DELAYED|LOW_PRIORITY|HIGH_PRIORITY))*\\s+INTO\\s+" + ID + "\\s*",
  "i",
);
function insertProblem(stmt) {
  const m = INSERT_HEAD.exec(stmt);
  if (!m) return /^(INSERT|REPLACE)\b/i.test(stmt) ? "has an INSERT it cannot check" : null;
  const rest = stmt.slice(m[0].length);
  if (/^VALUES?\b/i.test(rest)) return null;
  if (/^\(\s*`/.test(rest)) {
    const close = rest.indexOf(")");
    if (close === -1) return null; // long column list, cut off in the window
    if (/^\s*VALUES?\b/i.test(rest.slice(close + 1))) return null;
  }
  return "copies data with INSERT ... SELECT";
}

const unq = (s) => s.replace(/``/g, "`").replace(/''/g, "'");
const qid = (s) => "`" + String(s).replace(/`/g, "``") + "`";

function trimEnd(s) {
  return s.replace(/[\r\s]+$/, "");
}

function endsWithSemicolon(buf) {
  let i = buf.length - 1;
  while (i >= 0 && (buf[i] === 0x0d || buf[i] === 0x20 || buf[i] === 0x09)) i--;
  return i >= 0 && buf[i] === 0x3b;
}

function startsWithCI(buf, word) {
  if (buf.length < word.length) return false;
  return buf.toString("latin1", 0, word.length).toUpperCase() === word;
}

/** Statement text without a leading version comment (/*!40000 ...). */
function statementText(buf) {
  const t = buf.toString("latin1", 0, Math.min(buf.length, 400));
  return t.replace(RX.versionComment, "");
}

// ----------------------------------------------------------------------------
// Header line
// ----------------------------------------------------------------------------
function writeHeader(meta) {
  return Buffer.from(HEADER_PREFIX + JSON.stringify({ v: 1, ...meta }) + "\n", "utf8");
}

function readHeader(line) {
  const t = trimEnd(line);
  if (!t.startsWith(HEADER_PREFIX)) return null;
  try {
    const meta = JSON.parse(t.slice(HEADER_PREFIX.length));
    return meta && typeof meta === "object" ? meta : null;
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------------
// Streams
// ----------------------------------------------------------------------------
function isGzip(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const b = Buffer.alloc(2);
    const n = fs.readSync(fd, b, 0, 2, 0);
    return n === 2 && b[0] === 0x1f && b[1] === 0x8b;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Open a dump for reading. onRawBytes(n) is called with the bytes read from
 * disk (compressed size for .gz), for progress.
 */
function openDump(filePath, onRawBytes) {
  const gzip = isGzip(filePath);
  const raw = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  if (onRawBytes) raw.on("data", (c) => onRawBytes(c.length));
  if (!gzip) return { stream: raw, raw, gzip };
  const gunzip = zlib.createGunzip();
  raw.on("error", (e) => gunzip.destroy(e));
  return { stream: raw.pipe(gunzip), raw, gzip };
}

/**
 * Transform: split into lines and call onLine(buf) for each (without "\n").
 * onLine returns null (drop), a Buffer, or an array of Buffers to pass on;
 * each is written followed by "\n".
 */
function lineTransform(onLine, onEnd) {
  let rest = null;
  const NL = Buffer.from("\n");
  function run(line, out) {
    const r = onLine(line);
    if (!r) return;
    if (Array.isArray(r)) for (const b of r) out.push(b, NL);
    else out.push(r, NL);
  }
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        const buf = rest ? Buffer.concat([rest, chunk]) : chunk;
        const out = [];
        let start = 0;
        let i;
        while ((i = buf.indexOf(0x0a, start)) !== -1) {
          run(buf.subarray(start, i), out);
          start = i + 1;
        }
        rest = start < buf.length ? Buffer.from(buf.subarray(start)) : null;
        if (out.length) this.push(Buffer.concat(out));
        cb();
      } catch (e) {
        cb(e);
      }
    },
    flush(cb) {
      try {
        const out = [];
        if (rest && rest.length) run(rest, out);
        if (onEnd) {
          const tail = onEnd();
          if (tail) for (const b of [].concat(tail)) out.push(b, NL);
        }
        if (out.length) this.push(Buffer.concat(out));
        cb();
      } catch (e) {
        cb(e);
      }
    },
  });
}

// ----------------------------------------------------------------------------
// Section tracking
// ----------------------------------------------------------------------------
class DumpWalker {
  constructor(defaultDb = null) {
    this.db = defaultDb;
    this.section = { kind: "preamble" };
    this.delim = ";";
  }

  get inBlock() {
    return this.delim !== ";";
  }

  /** Update state for one line. Returns { header, delimiterLine, text? }. */
  step(buf) {
    if (buf[0] === 0x2d && buf[1] === 0x2d && !this.inBlock) {
      const text = trimEnd(buf.toString("utf8"));
      let m;
      if ((m = RX.currentDb.exec(text))) {
        this.db = unq(m[1]);
        this.section = { kind: "dbheader", db: this.db };
        return { header: true, text };
      }
      if ((m = RX.table.exec(text))) {
        this.section = { kind: "table", part: "structure", name: unq(m[1]), db: this.db };
        return { header: true, text };
      }
      if ((m = RX.data.exec(text))) {
        this.section = { kind: "table", part: "data", name: unq(m[1]), db: this.db };
        return { header: true, text };
      }
      if ((m = RX.view.exec(text))) {
        this.section = { kind: "view", name: unq(m[1]), db: this.db };
        return { header: true, text };
      }
      if ((m = RX.events.exec(text))) {
        this.section = { kind: "events", db: this.db };
        return { header: true, text };
      }
      if ((m = RX.routines.exec(text))) {
        this.section = { kind: "routines", db: this.db };
        return { header: true, text };
      }
      return { header: false, text };
    }
    if ((buf[0] === 0x44 || buf[0] === 0x64) && buf.length < 64) {
      const m = RX.delimiter.exec(trimEnd(buf.toString("latin1")));
      if (m) {
        this.delim = m[1];
        return { header: false, delimiterLine: true };
      }
    }
    return { header: false };
  }
}

function itemKey(section) {
  if (section.kind === "table") return `table:${section.name}`;
  if (section.kind === "view") return `view:${section.name}`;
  if (section.kind === "routines" || section.kind === "events") return section.kind;
  return null;
}

// Lines mysqldump writes that must not reach the server.
function isDroppedPreambleLine(buf) {
  // MariaDB 10.11+ "sandbox mode" line: Oracle's mysql client rejects it.
  if (buf[0] === 0x2f && startsWithCI(buf, "/*M!999999\\-")) return true;
  return false;
}
function isReplicationLine(buf) {
  return startsWithCI(buf, "SET @@SESSION.SQL_LOG_BIN") || startsWithCI(buf, "SET @@GLOBAL.GTID_PURGED");
}

// ----------------------------------------------------------------------------
// Analyze
// ----------------------------------------------------------------------------
/**
 * Read the whole file once and describe it. Never throws for bad content:
 * problems are listed in result.problems.
 */
function analyzeDump(filePath) {
  return new Promise((resolve, reject) => {
    let meta = null;
    let headerDb = null;
    let lineNo = 0;
    let completed = false;
    let multiDb = false;
    const problems = [];
    const usedDbs = new Set();
    const createdDbs = new Set();
    const dbs = new Map(); // dbName|null → Map(key → item)
    const walker = new DumpWalker(null);
    let current = null; // current item
    let skipStmt = false;

    const addProblem = (msg) => {
      if (problems.length < 20) problems.push(msg);
    };
    const itemsOf = (db) => {
      if (!dbs.has(db)) dbs.set(db, new Map());
      return dbs.get(db);
    };

    function onLine(buf) {
      lineNo++;
      if (lineNo <= 20 && buf[0] === 0x2d) {
        const t = trimEnd(buf.toString("utf8"));
        if (lineNo === 1 && !meta) meta = readHeader(t);
        const m = RX.headerDb.exec(t);
        if (m && !headerDb) headerDb = m[1];
      }

      if (skipStmt) {
        if (endsWithSemicolon(buf)) skipStmt = false;
        return null;
      }

      const r = walker.step(buf);
      const sec = walker.section;
      if (r.header) {
        if (sec.kind === "dbheader") {
          multiDb = true;
          itemsOf(sec.db);
          current = null;
          return null;
        }
        const key = itemKey(sec);
        const items = itemsOf(sec.db);
        if (!items.has(key)) {
          items.set(key, {
            key,
            kind: sec.kind,
            name: sec.name || (sec.kind === "routines" ? "Stored procedures & functions" : "Scheduled events"),
            bytes: 0,
            hasStructure: false,
            hasData: false,
            hasTriggers: false,
          });
        }
        current = items.get(key);
        if (sec.kind === "table" && sec.part === "structure") current.hasStructure = true;
        return null;
      }

      if (r.text !== undefined) {
        if (r.text.startsWith("-- Dump completed")) completed = true;
        return null; // other comment lines
      }

      if (current) {
        current.bytes += buf.length + 1;
        if (sec.kind === "table" && sec.part === "data" && (buf[0] === 0x28 || startsWithCI(buf, "INSERT"))) {
          current.hasData = true;
        }
        if (sec.kind === "table" && r.delimiterLine && walker.inBlock) current.hasTriggers = true;
      }

      if (walker.inBlock || r.delimiterLine) return null; // routine / trigger body
      if (buf.length === 0 || buf[0] === 0x28 || buf[0] === 0x20 || buf[0] === 0x09) return null;

      if (buf[0] === 0x5c) {
        addProblem(`Line ${lineNo}: runs a mysql client command.`);
        return null;
      }
      if (isDroppedPreambleLine(buf)) return null;
      if (isReplicationLine(buf)) {
        if (!endsWithSemicolon(buf)) skipStmt = true;
        return null;
      }

      const stmt = statementText(buf);
      if (/^CREATE\s+(DATABASE|SCHEMA)\b/i.test(stmt)) {
        const m = /`((?:[^`]|``)+)`/.exec(stmt);
        if (m) createdDbs.add(unq(m[1]));
        if (sec.kind !== "dbheader") addProblem(`Line ${lineNo}: creates a database.`);
        return null;
      }
      const mu = RX.use.exec(stmt.trim());
      if (mu) {
        usedDbs.add(unq(mu[1]));
        return null;
      }
      for (const [rx, why] of FORBIDDEN) {
        if (rx.test(stmt)) {
          addProblem(`Line ${lineNo}: ${why}.`);
          return null;
        }
      }
      const q = QUALIFIED_TARGET.exec(stmt);
      if (q) {
        addProblem(`Line ${lineNo}: writes to a table in another database.`);
        return null;
      }
      const ins = insertProblem(stmt);
      if (ins) addProblem(`Line ${lineNo}: ${ins}.`);
      return null;
    }

    let opened;
    try {
      opened = openDump(filePath);
    } catch (e) {
      return reject(e);
    }
    pipeline(
      opened.stream,
      lineTransform(onLine),
      new Writable({ write: (_c, _e, cb) => cb() }),
      (err) => {
        if (err) {
          return reject(
            new Error(
              opened.gzip
                ? "The file could not be decompressed. It may be damaged or not a .gz backup."
                : "The file could not be read: " + err.message,
            ),
          );
        }
        // Single-database dump: items were filed under null.
        if (dbs.has(null)) {
          const single = (meta && meta.class) || headerDb || null;
          const items = dbs.get(null);
          dbs.delete(null);
          if (items.size) {
            if (dbs.has(single)) for (const [k, v] of items) dbs.get(single).set(k, v);
            else dbs.set(single, items);
          }
        }
        resolve({
          format: meta ? "hicad" : headerDb || multiDb ? "mysqldump" : "unknown",
          meta,
          headerDb,
          multiDb,
          completed,
          gzip: opened.gzip,
          fileBytes: fs.statSync(filePath).size,
          usedDbs: [...usedDbs],
          createdDbs: [...createdDbs],
          databases: [...dbs.entries()].map(([name, items]) => ({
            name,
            items: [...items.values()],
          })),
          problems,
        });
      },
    );
  });
}

// ----------------------------------------------------------------------------
// Restore filter
// ----------------------------------------------------------------------------
/**
 * opts.selection  Map<dbName, Set<itemKey>> — what to restore
 * opts.defaultDb  database the items of a single-database dump belong to
 * opts.mode       "replace": drop and recreate each chosen table from the file
 *                 "merge":   keep existing tables and rows, add rows that are
 *                            missing (INSERT IGNORE); views, routines, events
 *                            and triggers are left as they are
 */
function createRestoreFilter({ selection, defaultDb = null, mode = "replace" }) {
  const walker = new DumpWalker(defaultDb);
  const structureSeen = new Set();
  let skipStmt = false;

  const included = (sec) => {
    const key = itemKey(sec);
    if (!key) return false;
    const set = selection.get(sec.db == null ? defaultDb : sec.db);
    return !!set && set.has(key);
  };
  const dbSelected = (db) => {
    const set = selection.get(db);
    return !!set && set.size > 0;
  };

  function stripDefiner(buf) {
    if (buf.indexOf("DEFINER") === -1) return buf;
    if (!(buf[0] === 0x2f || startsWithCI(buf, "CREATE") || walker.inBlock)) return buf;
    return Buffer.from(
      buf.toString("utf8").replace(/DEFINER\s*=\s*(`[^`]*`|'[^']*'|[^\s@]+)@(`[^`]*`|'[^']*'|[^\s*]+)/g, ""),
      "utf8",
    );
  }

  return lineTransform((buf) => {
    if (skipStmt) {
      if (endsWithSemicolon(buf)) skipStmt = false;
      return null;
    }
    const r = walker.step(buf);
    const sec = walker.section;

    if (r.header) {
      if (sec.kind === "table" && included(sec)) {
        const tkey = `${sec.db == null ? defaultDb : sec.db}\u0000${sec.name}`;
        if (sec.part === "structure") structureSeen.add(tkey);
        else if (mode === "replace" && !structureSeen.has(tkey)) {
          // Data-only backup: replace the rows, keep the table.
          return Buffer.from(`DELETE FROM ${qid(sec.name)};`);
        }
      }
      return null;
    }
    if (r.text !== undefined) return null; // comment lines

    if (buf[0] === 0x5c) return null; // client commands (also refused by analyze)
    if (isDroppedPreambleLine(buf)) return null;
    if (!walker.inBlock && isReplicationLine(buf)) {
      if (!endsWithSemicolon(buf)) skipStmt = true;
      return null;
    }

    // Only mysqldump's own "-- Current Database" header may switch or create
    // a database; anywhere else such a line is dropped.
    const c0 = buf[0] | 0x20; // lower-case first byte
    if (!walker.inBlock && sec.kind !== "dbheader" && (c0 === 0x75 || c0 === 0x63 || buf[0] === 0x2f)) {
      const stmt = statementText(buf);
      if (/^CREATE\s+(DATABASE|SCHEMA)\b/i.test(stmt) || RX.use.test(stmt.trim())) return null;
    }

    if (sec.kind === "preamble") return buf;

    if (sec.kind === "dbheader") {
      const stmt = statementText(buf).trim();
      const mu = RX.use.exec(stmt);
      if (mu) {
        const db = unq(mu[1]);
        return dbSelected(db) ? Buffer.from(`USE ${qid(db)};`) : null;
      }
      return null; // CREATE DATABASE and anything else
    }

    if (!included(sec)) return null;

    const tkey = `${sec.db == null ? defaultDb : sec.db}\u0000${sec.name}`;

    if (mode === "merge") {
      if (sec.kind !== "table") return null;
      if (r.delimiterLine || walker.inBlock) return null; // triggers already exist
      if (startsWithCI(buf, "DROP TABLE")) return null;
      if (startsWithCI(buf, "CREATE TABLE `")) {
        return Buffer.concat([Buffer.from("CREATE TABLE IF NOT EXISTS "), buf.subarray(13)]);
      }
      if (startsWithCI(buf, "INSERT INTO ")) {
        return Buffer.concat([Buffer.from("INSERT IGNORE INTO "), buf.subarray(12)]);
      }
      return buf;
    }

    // replace
    if (
      sec.kind === "table" &&
      sec.part === "data" &&
      !structureSeen.has(tkey) &&
      (r.delimiterLine || walker.inBlock)
    ) {
      return null; // data-only backup: the table and its triggers stay
    }
    return stripDefiner(buf);
  });
}

module.exports = {
  HEADER_PREFIX,
  writeHeader,
  readHeader,
  openDump,
  analyzeDump,
  createRestoreFilter,
  lineTransform,
  qid,
};
