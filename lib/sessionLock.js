/**
 * Session lock (lock screen) state, kept on the server.
 *
 * The dashboard locks itself after SESSION_IDLE_MINUTES without activity, or
 * from Lock Screen, and tells the server (POST /api/session/lock). From then
 * on every request made with that login token is refused with 423
 * SESSION_LOCKED (middware/authentication.js) until the user unlocks with
 * their own password (POST /api/session/unlock), except:
 *   - unlock, lock status and sign out (routes use verifyToken.allowLocked);
 *   - status, progress and download requests (GET) of work already running,
 *     so report generation, calculations, backups and async exports carry on
 *     and their results can still be fetched;
 *   - the async-export loopback replay of a request accepted before the lock.
 *
 * State is per login token (one browser login; all its tabs share the token)
 * and lives in memory: a server restart forgets the server-side lock, but the
 * browser stays locked and still needs the password to unlock.
 */

"use strict";

const crypto = require("crypto");

/** Idle time before the dashboard locks (the one setting; minutes). */
const IDLE_MINUTES = (() => {
  const n = Number(process.env.SESSION_IDLE_MINUTES);
  return Number.isFinite(n) && n > 0 ? n : 5;
})();

/** An expired token may still be unlocked (and renewed) for this long. */
const RENEW_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Wrong passwords allowed per user before unlocking is paused. */
const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 15 * 60 * 1000;

const REASONS = ["idle", "manual", "expired"];

const locks = new Map(); // tokenKey -> { userId, reason, at, expMs }
const fails = new Map(); // userId -> { count, first }

const tokenKey = (token) =>
  crypto.createHash("sha256").update(String(token || "")).digest("hex");

/** The lock on this token, or null. */
function lockedEntry(token) {
  if (!token) return null;
  return locks.get(tokenKey(token)) || null;
}

function lock(token, decoded, reason) {
  const key = tokenKey(token);
  const existing = locks.get(key);
  if (existing) return existing;
  const entry = {
    userId: decoded && decoded.user_id ? String(decoded.user_id) : "",
    reason: REASONS.includes(reason) ? reason : "manual",
    at: Date.now(),
    expMs: decoded && decoded.exp ? decoded.exp * 1000 : Date.now() + 8 * 3600 * 1000,
  };
  locks.set(key, entry);
  return entry;
}

function unlock(token) {
  return locks.delete(tokenKey(token));
}

// ── Requests a locked session may still make ────────────────────────────────
// GET/HEAD only, and only for paths that read the state or result of work
// already running: .../status, .../progress, .../job(s)/..., .../download/...,
// .../result, and names such as monthend-status, status-payroll,
// attachment-status.
const RUNNING_WORK_SEGMENT =
  /^(status|progress|result|results|download|downloads|job|jobs)$|(^|-)(status|progress)($|-)/i;

function allowedWhileLocked(req) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  return path
    .split("/")
    .filter(Boolean)
    .some((segment) => RUNNING_WORK_SEGMENT.test(decodeURIComponentSafe(segment)));
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function lockedError(entry) {
  return {
    code: "SESSION_LOCKED",
    reason: entry ? entry.reason : "idle",
    message: "This session is locked. Enter your password to unlock it.",
  };
}

// ── Unlock throttle (per user) ──────────────────────────────────────────────
function retryAfterMs(userId) {
  const rec = fails.get(String(userId));
  if (!rec) return 0;
  const age = Date.now() - rec.first;
  if (age > FAIL_WINDOW_MS) {
    fails.delete(String(userId));
    return 0;
  }
  return rec.count >= MAX_FAILS ? FAIL_WINDOW_MS - age : 0;
}

function recordFail(userId) {
  const key = String(userId);
  const rec = fails.get(key);
  if (!rec || Date.now() - rec.first > FAIL_WINDOW_MS) {
    fails.set(key, { count: 1, first: Date.now() });
  } else {
    rec.count += 1;
  }
}

function clearFails(userId) {
  fails.delete(String(userId));
}

// Forget locks of tokens that can no longer be renewed, and old failures.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of locks) {
    if (now - v.expMs > RENEW_WINDOW_MS) locks.delete(k);
  }
  for (const [k, v] of fails) {
    if (now - v.first > FAIL_WINDOW_MS) fails.delete(k);
  }
}, 10 * 60 * 1000).unref();

/** The bearer token of a request (header, or ?token= as verifyToken accepts). */
function requestToken(req) {
  const header = req.headers["authorization"];
  if (header && header.startsWith("Bearer ")) return header.split(" ")[1];
  return req.query && req.query.token ? String(req.query.token) : null;
}

module.exports = {
  IDLE_MINUTES,
  RENEW_WINDOW_MS,
  lockedEntry,
  lock,
  unlock,
  allowedWhileLocked,
  lockedError,
  retryAfterMs,
  recordFail,
  clearFails,
  requestToken,
};
