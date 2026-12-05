// ============================================================================
// proxy.js — HTTPS front door for the payroll app, shareable between apps.
//
// NAVY, DIA and DSA Payroll can run on one server and all be reached on the
// normal ports (https://navypayroll.local, https://diapayroll.local, ...):
//
//   - On start, this proxy records its app in a folder every payroll app on
//     the server can see (PAYROLL_PROXY_DIR, default
//     C:\ProgramData\HicadPayroll\proxy-sites): domain, app port, certificate.
//   - Whichever proxy gets HTTPS_PORT (normally 443) first serves EVERY app in
//     that folder: it picks the app by the name in the address and gives the
//     browser that app's own certificate (SNI), then forwards to that app.
//   - The other proxies wait in standby and try again every few seconds, so
//     if the serving proxy stops, another one takes over.
//   - Opened by IP address or "localhost": with one app, redirect to its
//     domain (as before); with several, show a page linking to each app.
//
// One app on its own works exactly as before. An app set up on a different
// HTTPS port (e.g. 8443) still serves its own port, and is also reachable
// through the shared one.
// ============================================================================

const httpProxy = require("http-proxy");
const https = require("https");
const http = require("http");
const tls = require("tls");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dotenv = require("dotenv");

const APP_ID = "dsa";
const APP_NAME = "DSA Payroll";

const envFile =
  process.env.NODE_ENV === "production" ? ".env.production" : ".env.local";
dotenv.config({ path: path.resolve(__dirname, envFile) });

const TARGET_PORT = parseInt(process.env.PORT);
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT);
const HTTP_PORT = parseInt(process.env.HTTP_PORT);
const LOCAL_IP = process.env.LOCAL_IP;
const DOMAIN = (process.env.LOCAL_DOMAIN || "").trim().toLowerCase();
const BIND_ADDRESS = process.env.BIND_ADDRESS;

const SITES_DIR =
  process.env.PAYROLL_PROXY_DIR ||
  (process.env.ProgramData
    ? path.join(process.env.ProgramData, "HicadPayroll", "proxy-sites")
    : path.join(os.homedir(), ".hicad-payroll", "proxy-sites"));
const RELOAD_MS = 5000; // how often the site list is re-read
const RETRY_MS = parseInt(process.env.PROXY_RETRY_MS) || 5000; // standby retry
const CERT_FILE = path.join(__dirname, "cert.pem");
const KEY_FILE = path.join(__dirname, "key.pem");

const banner = `${APP_NAME} — HTTPS Proxy`;
console.log(banner);
console.log("=".repeat(banner.length));
console.log(`BIND_ADDRESS : ${BIND_ADDRESS}`);
console.log(`HTTPS_PORT   : ${HTTPS_PORT}`);
console.log(`HTTP_PORT    : ${HTTP_PORT}`);
console.log(`TARGET_PORT  : ${TARGET_PORT}`);
console.log(`DOMAIN       : ${DOMAIN}`);
console.log(`LOCAL_IP     : ${LOCAL_IP}`);
console.log(`SITES FOLDER : ${SITES_DIR}`);
console.log("");

// ── This app's certificate (also the default for IP / no-SNI requests) ─────
let ownSsl;
try {
  ownSsl = { key: fs.readFileSync(KEY_FILE), cert: fs.readFileSync(CERT_FILE) };
} catch (e) {
  console.error("❌ SSL certs not found. Run setup.bat to generate them.");
  process.exit(1);
}

const ownCtx = tls.createSecureContext(ownSsl);

// ── Register this app for the shared proxy ─────────────────────────────────
const ownSite = {
  version: 1,
  id: APP_ID,
  app: APP_NAME,
  domain: DOMAIN,
  target: TARGET_PORT,
  httpsPort: HTTPS_PORT,
  cert: CERT_FILE,
  key: KEY_FILE,
};
// One file per installation (named after its folder), so two copies of the
// same app on one server, e.g. a test and a live one, do not overwrite each other.
const OWN_NAME = `${APP_ID}-${require("crypto").createHash("sha1").update(path.resolve(__dirname).toLowerCase()).digest("hex").slice(0, 8)}.json`;
const ownFile = path.join(SITES_DIR, OWN_NAME);
function register() {
  try {
    fs.mkdirSync(SITES_DIR, { recursive: true });
    const body = JSON.stringify({ ...ownSite, folder: __dirname, updated: new Date().toISOString() }, null, 2);
    fs.writeFileSync(ownFile + ".tmp", body);
    fs.renameSync(ownFile + ".tmp", ownFile);
  } catch (e) {
    console.warn(`⚠️  Could not record this app in ${SITES_DIR}: ${e.message}`);
    console.warn("   Other payroll apps on this server will not be able to reach it on their port.");
  }
}
if (DOMAIN && TARGET_PORT) register();

// ── Known sites: this app plus every registered one ────────────────────────
let sites = new Map(); // domain → { app, domain, target, ctx }
const certCache = new Map(); // "cert|key" → { stamp, ctx }

function contextFor(certPath, keyPath) {
  const stamp = [certPath, keyPath].map((f) => fs.statSync(f).mtimeMs).join("|");
  const cached = certCache.get(certPath + "|" + keyPath);
  if (cached && cached.stamp === stamp) return cached.ctx;
  const ctx = tls.createSecureContext({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) });
  certCache.set(certPath + "|" + keyPath, { stamp, ctx });
  return ctx;
}

let lastSummary = "";
function loadSites() {
  const found = new Map();
  if (DOMAIN && TARGET_PORT) {
    found.set(DOMAIN, { app: APP_NAME, domain: DOMAIN, target: TARGET_PORT, ctx: ownCtx, own: true });
  }
  let files = [];
  try {
    files = fs.readdirSync(SITES_DIR).filter((f) => f.endsWith(".json")).sort();
  } catch {
    /* no folder yet: only this app */
  }
  for (const f of files) {
    if (f === OWN_NAME) continue;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(SITES_DIR, f), "utf8"));
      const domain = String(s.domain || "").trim().toLowerCase();
      const target = parseInt(s.target);
      if (!domain || !target) continue;
      const entry = { app: s.app || f.replace(/\.json$/, ""), domain, target, updated: Date.parse(s.updated) || 0, file: f };
      const prev = found.get(domain);
      if (prev) {
        // Two entries for one name: keep this app's own, else the most recently registered.
        const keepNew = !prev.own && entry.updated > prev.updated;
        const [kept, dropped] = keepNew ? [entry, prev] : [prev, entry];
        console.warn(`⚠️  ${dropped.app} (${dropped.file || "this app"}) and ${kept.app} both use the domain ${domain}; using ${kept.app}.`);
        if (!keepNew) continue;
      }
      entry.ctx = contextFor(s.cert, s.key);
      found.set(domain, entry);
    } catch (e) {
      console.warn(`⚠️  Skipping ${f} in ${SITES_DIR}: ${e.message}`);
    }
  }
  sites = found;
  const summary = [...found.values()].map((s) => `${s.domain} → ${s.app} (port ${s.target})`).join("; ");
  if (summary !== lastSummary) {
    console.log(`🌐 Sites: ${summary || "(none)"}`);
    lastSummary = summary;
  }
}
loadSites();
setInterval(loadSites, RELOAD_MS).unref();

// ── Proxy ──────────────────────────────────────────────────────────────────
const proxy = httpProxy.createProxyServer({ secure: false });

proxy.on("error", (err, req, res) => {
  const app = req && req._site ? req._site.app : APP_NAME;
  console.error(`❌ Proxy error (${app}):`, err.message);
  if (res && typeof res.writeHead === "function" && !res.headersSent) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Bad Gateway", message: `${app} is not answering: ${err.message}` }));
  } else if (res && typeof res.destroy === "function") {
    res.destroy(); // a websocket
  }
});

// ── Helpers ────────────────────────────────────────────────────────────────
const hostOf = (req) => (req.headers.host || "").replace(/:\d+$/, "").toLowerCase();

// Is this an IP address or localhost rather than a domain name?
function isAddress(h) {
  if (!h) return true;
  return h === "localhost" || h === LOCAL_IP || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith("[");
}

// The address of a site on this server's HTTPS port
function siteUrl(domain, url, port) {
  return port === 443 ? `https://${domain}${url}` : `https://${domain}:${port}${url}`;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function chooserPage(res, port) {
  const links = [...sites.values()]
    .sort((a, b) => a.app.localeCompare(b.app))
    .map((s) => `<li><a href="${esc(siteUrl(s.domain, "/", port))}">${esc(s.app)}</a> <span>${esc(s.domain)}</span></li>`)
    .join("");
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Payroll</title>
<style>body{font-family:Arial,sans-serif;background:#f3f4f6;margin:0;padding:48px}
main{max-width:520px;margin:auto;background:#fff;border-radius:8px;padding:24px 32px;box-shadow:0 1px 4px #0002}
h1{font-size:20px}ul{list-style:none;padding:0}li{margin:14px 0}a{font-size:17px;color:#1d4ed8}
span{color:#6b7280;font-size:13px;margin-left:8px}</style></head>
<body><main><h1>Choose a payroll application</h1><ul>${links}</ul></main></body></html>`);
}

// Where a request goes: { site } to forward, or { redirect } / { chooser }
function route(req, port) {
  const host = hostOf(req);
  const site = sites.get(host);
  if (site) return { site };
  if (isAddress(host) || !host) {
    if (sites.size > 1) return { chooser: true };
    const only = sites.get(DOMAIN) || [...sites.values()][0];
    if (only) return { redirect: siteUrl(only.domain, req.url, port) };
  }
  return { unknown: host };
}

// ── HTTPS server ───────────────────────────────────────────────────────────
const httpsServer = https.createServer(
  {
    ...ownSsl,
    SNICallback: (servername, cb) => {
      const site = sites.get(String(servername || "").toLowerCase());
      cb(null, site ? site.ctx : undefined);
    },
  },
  (req, res) => {
    const r = route(req, HTTPS_PORT);
    if (r.site) {
      req._site = r.site;
      return proxy.web(req, res, { target: `https://127.0.0.1:${r.site.target}` });
    }
    if (r.redirect) {
      console.log(`[redirect] ${req.headers.host}${req.url} → ${r.redirect}`);
      res.writeHead(301, { Location: r.redirect });
      return res.end();
    }
    if (r.chooser) return chooserPage(res, HTTPS_PORT);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`No payroll application is set up for ${r.unknown} on this server.`);
  },
);

// websockets (live notifications) go to the same app as the page
httpsServer.on("upgrade", (req, socket, head) => {
  const site = sites.get(hostOf(req));
  if (!site) return socket.destroy();
  req._site = site;
  proxy.ws(req, socket, head, { target: `https://127.0.0.1:${site.target}` });
});

// ── HTTP server → redirect to HTTPS ────────────────────────────────────────
const httpServer = http.createServer((req, res) => {
  const r = route(req, HTTPS_PORT);
  if (r.chooser) return chooserPage(res, HTTPS_PORT);
  const location = r.site ? siteUrl(r.site.domain, req.url, HTTPS_PORT) : r.redirect;
  if (!location) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end(`No payroll application is set up for ${r.unknown} on this server.`);
  }
  res.writeHead(301, { Location: location });
  res.end();
});

// ── Listening, with standby when another payroll proxy has the port ────────
function holderOf(port) {
  // Another registered payroll app set up on the same port is the likely holder.
  const others = [...sites.values()].filter((s) => !s.own).map((s) => s.app);
  return others.length ? `probably another payroll app's proxy (${others.join(", ")})` : "another program";
}

function listen(server, port, label, onUp) {
  let waiting = false;
  let warnedAt = 0;
  const attempt = () => server.listen(port, BIND_ADDRESS);
  server.on("listening", () => {
    if (waiting) console.log(`✅ Took over ${label} port ${port}: now serving every payroll app registered on this server.`);
    waiting = false;
    onUp();
  });
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      const now = Date.now();
      if (!waiting || now - warnedAt > 10 * 60 * 1000) {
        console.log(
          `⏸  ${label} port ${port} is in use by ${holderOf(port)}. ` +
            `Standing by; trying again every ${RETRY_MS / 1000} s.`,
        );
        warnedAt = now;
      }
      waiting = true;
      return setTimeout(attempt, RETRY_MS);
    }
    if (err.code === "EACCES") {
      console.error(`❌ Permission denied on ${label} port ${port}.`);
      console.error(`   Run: netsh http add urlacl url=${label.toLowerCase()}://+:${port}/ user="NT AUTHORITY\\NETWORK SERVICE"`);
    } else {
      console.error(`❌ ${label} server error:`, err.message);
    }
    if (label === "HTTPS") process.exit(1);
  });
  attempt();
}

listen(httpsServer, HTTPS_PORT, "HTTPS", () => {
  const suffix = HTTPS_PORT === 443 ? "" : ":" + HTTPS_PORT;
  if (BIND_ADDRESS === "0.0.0.0") {
    console.log(`🔒 HTTPS proxy  → https://${DOMAIN}${suffix}`);
    console.log(`   Also at      → https://${LOCAL_IP}${suffix}`);
  } else {
    console.log(`🔒 HTTPS proxy  → https://localhost:${HTTPS_PORT}`);
  }
  console.log(`   Forwarding   → https://127.0.0.1:${TARGET_PORT}`);
  console.log(`   Serving      → ${[...sites.keys()].join(", ")}`);
});

listen(httpServer, HTTP_PORT, "HTTP", () => {
  console.log(`↪  HTTP redirect → port ${HTTP_PORT} → https on port ${HTTPS_PORT}`);
});

