// ============================================================================
// middware/maintenanceGate.js
//
// While a restore is running, keep people out of the databases it is
// rewriting (see lib/maintenance.js). Mounted before every API route.
//
//   - Master restore (allClasses): every API call is refused, including
//     logins, because users, roles and personnel are being replaced.
//   - Class restore: calls made in that class are refused. Logging in to or
//     switching to that class is refused by the login and switch routes.
//
// The token is only decoded here, not verified: the gate can only refuse a
// request, never let one through that verifyToken would stop.
// ============================================================================

const jwt = require("jsonwebtoken");
const maintenance = require("../lib/maintenance");

// Calls that must keep working during a restore: its own progress stream
// and the status check the pages poll.
const ALLOW = [
  /^\/api\/restore-db\/progress\//,
  /^\/api\/maintenance\/status$/,
  /^\/health$/,
];

function tokenOf(req) {
  const h = req.headers["authorization"];
  if (h && h.startsWith("Bearer ")) return h.slice(7);
  if (req.query && typeof req.query.token === "string") return req.query.token;
  return null;
}

function classOf(req) {
  const token = tokenOf(req);
  if (!token) return null;
  try {
    const d = jwt.decode(token);
    return d && d.current_class ? d.current_class : null;
  } catch {
    return null;
  }
}

function maintenanceGate(req, res, next) {
  const op = maintenance.current();
  if (!op || !op.blockUsers) return next();
  if (ALLOW.some((rx) => rx.test(req.path))) return next();

  if (op.allClasses || maintenance.blocks(classOf(req))) {
    res.setHeader("Retry-After", "120");
    return res.status(503).json({
      success: false,
      maintenance: true,
      error: maintenance.message(),
      message: maintenance.message(),
    });
  }
  next();
}

function mount(app) {
  app.get("/api/maintenance/status", (req, res) => {
    res.json(maintenance.publicStatus());
  });
  app.use(maintenanceGate);
}

module.exports = { maintenanceGate, mount };
