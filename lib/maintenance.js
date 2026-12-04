// ============================================================================
// lib/maintenance.js
//
// One backup or restore at a time, and a way to keep people out of a
// database while it is being restored.
//
// The server runs as a single Node process, so the state lives in memory.
//
//   acquire(op)       start an operation; throws BusyError if one is running
//   waitAndAcquire()  same, but waits for the running one (scheduled backups)
//   release(id)       end it
//   blocks(db)        is this database closed to users right now?
//   current()         the running operation, or null
//
// An operation:
//   kind        'backup' | 'restore'
//   label       what people are told ("Restore of OFFICERS")
//   databases   databases closed to users (restore only)
//   allClasses  true when every class is closed (a master restore)
//   blockUsers  false for backups: they read a snapshot and lock nothing
//   by          { id, name } of the user who started it
// ============================================================================

const crypto = require("crypto");

let running = null;

class BusyError extends Error {
  constructor(op) {
    super(
      `${op.label || "Another backup or restore"} is already running` +
        (op.by && op.by.name ? ` (started by ${op.by.name})` : "") +
        ". Try again when it has finished.",
    );
    this.status = 409;
    this.code = "busy";
  }
}

function current() {
  return running;
}

function acquire(op) {
  if (running) throw new BusyError(running);
  running = {
    id: crypto.randomUUID(),
    kind: op.kind,
    label: op.label || op.kind,
    databases: (op.databases || []).filter(Boolean),
    allClasses: !!op.allClasses,
    blockUsers: !!op.blockUsers,
    by: op.by || null,
    startedAt: new Date().toISOString(),
  };
  return running;
}

/** Wait (polling) until nothing is running, then acquire. */
async function waitAndAcquire(op, { timeoutMs = 2 * 60 * 60 * 1000, everyMs = 15000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      return acquire(op);
    } catch (e) {
      if (!(e instanceof BusyError) || Date.now() > until) throw e;
      await new Promise((r) => setTimeout(r, everyMs));
    }
  }
}

/** Close more databases to users while the operation runs. */
function widen(id, { databases = [], allClasses = false, blockUsers = true } = {}) {
  if (!running || running.id !== id) return;
  running.databases = [...new Set([...running.databases, ...databases.filter(Boolean)])];
  running.allClasses = running.allClasses || allClasses;
  running.blockUsers = running.blockUsers || blockUsers;
}

function release(id) {
  if (running && running.id === id) running = null;
}

function blocks(dbName) {
  if (!running || !running.blockUsers) return false;
  if (running.allClasses) return true;
  return !!dbName && running.databases.includes(dbName);
}

/** The message people see while they are kept out. */
function message() {
  if (!running) return "";
  return running.allClasses
    ? "The payroll system is being restored from a backup. Please wait a few minutes and try again."
    : "This payroll class is being restored from a backup. Please wait a few minutes and try again.";
}

/** What the frontend may know about the running operation. */
function publicStatus() {
  if (!running) return { busy: false };
  return {
    busy: true,
    kind: running.kind,
    label: running.label,
    allClasses: running.allClasses,
    blockUsers: running.blockUsers,
    startedAt: running.startedAt,
    by: running.by ? running.by.name : null,
  };
}

module.exports = {
  BusyError,
  current,
  acquire,
  waitAndAcquire,
  widen,
  release,
  blocks,
  message,
  publicStatus,
};
