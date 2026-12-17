const express = require("express");
const router = express.Router();
const jwt = require("jsonwebtoken");
const sessionLock = require("../lib/sessionLock");
const { isInternalReplay } = require("./asyncExport");

const SECRET = process.env.JWT_SECRET;
if (!SECRET) {
  throw new Error("JWT_SECRET is not set in environment variables");
}

/**
 * verifyToken                refuses a locked session with 423 SESSION_LOCKED
 *                            (lib/sessionLock.js), except status/progress/
 *                            download reads of work already running
 * verifyToken.allowLocked    lets a locked session through (unlock, lock
 *                            status, sign out)
 */
const authenticate = ({ allowLocked }) => (req, res, next) => {
  const bearerHeader = req.headers["authorization"];
  let token = null;

  if (bearerHeader && bearerHeader.startsWith("Bearer ")) {
    token = bearerHeader.split(" ")[1];
  }

  if (!token && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    return res.status(403).json({ message: "No token provided" });
  }

  jwt.verify(token, SECRET, (err, decoded) => {
    if (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(401).json({ message: "Token has expired" });
      }
      return res.status(401).json({ message: "Invalid token" });
    }

    // Session lock (lock screen)
    if (!allowLocked) {
      const locked = sessionLock.lockedEntry(token);
      if (
        locked &&
        !sessionLock.allowedWhileLocked(req) &&
        !isInternalReplay(req)
      ) {
        return res.status(423).json(sessionLock.lockedError(locked));
      }
    }
    req.auth_token = token;
    req.token_payload = decoded;

    // Attach user info to the request object
    req.user_id = decoded.user_id;
    req.user_fullname = decoded.full_name;
    req.user_name = decoded.name;
    req.user_rank = decoded.rank;
    req.email = decoded.email;
    req.user_role = decoded.role;
    req.primary_class = decoded.primary_class;
    req.current_class = decoded.current_class;

    // Set database context based on user's current class
    if (decoded.current_class) {
      try {
        const pool = require("../config/db");

        const databaseName = decoded.current_class;
        const sessionId = decoded.user_id.toString();

        // ⬅️ Set on request object FIRST
        req.current_database = databaseName;
        req.session_id = sessionId;

        // Get session context
        const sessionContext = pool._getSessionContext
          ? pool._getSessionContext()
          : null;

        if (sessionContext) {
          // Run entire request chain in this context
          return sessionContext.run(sessionId, () => {
            try {
              pool.useDatabase(databaseName, sessionId);
              console.log(
                `🔄 DB set to: ${databaseName} for user: ${decoded.user_id}`,
              );
              next();
            } catch (dbError) {
              console.error("❌ Database context error:", dbError);
              return res
                .status(500)
                .json({ message: "Database context error" });
            }
          });
        } else {
          // Fallback without sessionContext
          pool.useDatabase(databaseName, sessionId);
          console.log(
            `🔄 DB set to: ${databaseName} for user: ${decoded.user_id}`,
          );
          return next();
        }
      } catch (dbError) {
        console.error("❌ Database context error:", dbError);
        return res.status(500).json({ message: "Database context error" });
      }
    } else {
      // Pre-login (self-service) tokens carry no current_class —
      // personnel data, payslips and mail live in the officers DB.
      const pool = require("../config/db");
      const config = require("../config");
      pool.useDatabase(process.env.DB_OFFICERS || config.databases.officers);
      return next();
    }
  });
};

const verifyToken = authenticate({ allowLocked: false });
verifyToken.allowLocked = authenticate({ allowLocked: true });

module.exports = verifyToken;
