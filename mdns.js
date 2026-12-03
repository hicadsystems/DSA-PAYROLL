/**
 * DSA Payroll - mDNS Responder (multi-interface)
 * Advertises dsapayroll.local on the LAN automatically.
 * Uses LOCAL_IP from the env file when it exists on an adapter;
 * otherwise auto-detects usable LAN adapters.
 *
 * Run standalone : node mdns.js
 * Run as service : added automatically via install-service.js
 */

const os     = require('os');
const dgram  = require('dgram');
const path   = require('path');
const dotenv = require('dotenv');

const envFile = process.env.NODE_ENV === 'production' ? '.env.production' : '.env.local';
dotenv.config({ path: path.resolve(__dirname, envFile) });

const DOMAIN      = (process.env.LOCAL_DOMAIN || 'dsapayroll.local').replace(/\.$/, '') + '.';
const DOMAIN_LC   = DOMAIN.toLowerCase();
const PREFERRED   = (process.env.LOCAL_IP || '').trim();   // used to break ties if 2 NICs share a subnet
const MDNS_ADDR   = '224.0.0.251';
const MDNS_PORT   = 5353;
const REFRESH_MS  = 10000;   // how often to re-scan network interfaces
const TTL_SECONDS = 120;

// Adapters we never want to announce on (virtual / VPN / bluetooth)
const VIRTUAL_RE = /vethernet|vmware|virtualbox|vbox|hyper-v|docker|wsl|loopback|bluetooth|tailscale|zerotier|npcap|tap-|vpn|pseudo/i;
const WIFI_RE    = /wi-?fi|wlan|wireless/i;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
let staleWarned = false;

// ── IP helpers ────────────────────────────────────────────
const ipToInt = (ip) => ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0) >>> 0;
const sameSubnet = (a, b, mask) => {
  const m = ipToInt(mask);
  return ((ipToInt(a) & m) >>> 0) === ((ipToInt(b) & m) >>> 0);
};

// ── Usable LAN interfaces (IPv4, not loopback/link-local/virtual) ──
function getInterfaces() {
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (VIRTUAL_RE.test(name)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;      // no DHCP / link-local
      list.push({ name, ip: a.address, netmask: a.netmask, key: `${a.address}/${a.netmask}` });
    }
  }
  // Order: LOCAL_IP first, then wired before Wi-Fi, then by name
  list.sort((x, y) => {
    const px = x.ip === PREFERRED ? 0 : 1, py = y.ip === PREFERRED ? 0 : 1;
    if (px !== py) return px - py;
    const wx = WIFI_RE.test(x.name) ? 1 : 0, wy = WIFI_RE.test(y.name) ? 1 : 0;
    if (wx !== wy) return wx - wy;
    return x.name.localeCompare(y.name);
  });

  // If LOCAL_IP is set and really exists on this machine, use ONLY that IP.
  // If it's stale (IP changed), warn once and fall back to auto-detect.
  if (PREFERRED) {
    const pinned = list.filter((i) => i.ip === PREFERRED);
    if (pinned.length) { staleWarned = false; return pinned; }
    if (!staleWarned) {
      log(`LOCAL_IP=${PREFERRED} not found on any adapter - falling back to auto-detect. Update .env.local if the server IP changed.`);
      staleWarned = true;
    }
  }
  return list;
}

// ── DNS packet helpers ────────────────────────────────────
function encodeName(n) {
  const buf = [];
  for (const label of n.replace(/\.$/, '').split('.')) {
    buf.push(label.length, ...Buffer.from(label));
  }
  buf.push(0);
  return Buffer.from(buf);
}

function buildResponse(name, ip, { id = 0, echoQuestion = false, cacheFlush = true, ttl = TTL_SECONDS } = {}) {
  const nameBuf = encodeName(name);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x8400, 2);               // Response + Authoritative
  header.writeUInt16BE(echoQuestion ? 1 : 0, 4); // Questions
  header.writeUInt16BE(1, 6);                    // Answers

  let question = Buffer.alloc(0);
  if (echoQuestion) {
    question = Buffer.alloc(nameBuf.length + 4);
    nameBuf.copy(question, 0);
    question.writeUInt16BE(1, nameBuf.length);       // Type A
    question.writeUInt16BE(1, nameBuf.length + 2);   // Class IN
  }

  const rdata  = Buffer.from(ip.split('.').map(Number));
  const answer = Buffer.alloc(nameBuf.length + 10 + rdata.length);
  let o = 0;
  nameBuf.copy(answer, o); o += nameBuf.length;
  answer.writeUInt16BE(0x0001, o); o += 2;                        // Type A
  answer.writeUInt16BE(cacheFlush ? 0x8001 : 0x0001, o); o += 2;  // Class IN (+cache-flush)
  answer.writeUInt32BE(ttl, o); o += 4;
  answer.writeUInt16BE(4, o); o += 2;
  rdata.copy(answer, o);

  return Buffer.concat([header, question, answer]);
}

function readName(msg, offset) {
  const labels = [];
  let pos = offset, next = offset, jumped = false, guard = 0;
  while (pos < msg.length && guard++ < 30) {
    const len = msg[pos];
    if (len === 0) { if (!jumped) next = pos + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) next = pos + 2;
      pos = ((len & 0x3f) << 8) | msg[pos + 1];
      jumped = true;
      continue;
    }
    labels.push(msg.toString('utf8', pos + 1, pos + 1 + len));
    pos += len + 1;
    if (!jumped) next = pos;
  }
  return { name: labels.join('.') + '.', next };
}

function parseQuestions(msg) {
  const out = [];
  try {
    const count = msg.readUInt16BE(4);
    let offset = 12;
    for (let i = 0; i < count; i++) {
      const { name, next } = readName(msg, offset);
      out.push({ name, qtype: msg.readUInt16BE(next), qclass: msg.readUInt16BE(next + 2) });
      offset = next + 4;
    }
  } catch { /* malformed packet - return what we have */ }
  return out;
}

// ── Listener management (one socket per interface) ───────
let currentIfaces = [];
const listeners = new Map(); // key -> { iface, socket }

// Pick the single interface that should answer a given sender
function chooseInterface(senderIp) {
  const match = currentIfaces.find((i) => sameSubnet(i.ip, senderIp, i.netmask));
  return match || currentIfaces[0];
}

function announce(l, why) {
  const pkt = buildResponse(DOMAIN, l.iface.ip);
  const send = () => {
    try { l.socket.send(pkt, 0, pkt.length, MDNS_PORT, MDNS_ADDR); } catch { /* socket closed */ }
  };
  setTimeout(send, 1000);
  setTimeout(send, 3000);
  log(`Announcing ${DOMAIN} -> ${l.iface.ip} on ${l.iface.name} (${why})`);
}

function handleMessage(l, msg, rinfo) {
  if (msg.length < 12) return;
  if (msg.readUInt16BE(2) & 0x8000) return;       // ignore responses (incl. our own)

  const wanted = parseQuestions(msg).find(
    (q) => (q.qtype === 1 || q.qtype === 255) && q.name.toLowerCase() === DOMAIN_LC
  );
  if (!wanted) return;

  // Several sockets may hear the same packet; only the right interface answers
  const target = chooseInterface(rinfo.address);
  if (!target || target.key !== l.iface.key) return;

  const legacy = rinfo.port !== MDNS_PORT;        // plain DNS-style unicast query
  if (legacy) {
    const id  = msg.readUInt16BE(0);
    const pkt = buildResponse(DOMAIN, l.iface.ip, { id, echoQuestion: true, cacheFlush: false, ttl: 10 });
    l.socket.send(pkt, 0, pkt.length, rinfo.port, rinfo.address);
  } else {
    const pkt = buildResponse(DOMAIN, l.iface.ip);
    l.socket.send(pkt, 0, pkt.length, MDNS_PORT, MDNS_ADDR);
  }
  log(`Query from ${rinfo.address} -> answered ${l.iface.ip} via ${l.iface.name}${legacy ? ' (unicast)' : ''}`);
}

function closeListener(key, why) {
  const l = listeners.get(key);
  if (!l) return;
  listeners.delete(key);
  try { l.socket.close(); } catch { /* already closed */ }
  log(`Closed listener ${l.iface.name} ${l.iface.ip} (${why})`);
}

function openListener(iface) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const l = { iface, socket };
  listeners.set(iface.key, l);

  socket.on('error', (err) => {
    log(`Socket error on ${iface.name} ${iface.ip}: ${err.message}`);
    if (err.code === 'EACCES') log('Port 5353 needs elevated privileges - run the service as Administrator.');
    closeListener(iface.key, 'error; will retry on next scan');
  });

  socket.on('message', (msg, rinfo) => handleMessage(l, msg, rinfo));

  socket.bind(MDNS_PORT, () => {
    try {
      socket.addMembership(MDNS_ADDR, iface.ip);
      socket.setMulticastInterface(iface.ip);
      socket.setMulticastTTL(255);
      socket.setMulticastLoopback(true);
    } catch (err) {
      log(`Could not join multicast on ${iface.name} ${iface.ip}: ${err.message}`);
      closeListener(iface.key, 'join failed; will retry on next scan');
      return;
    }
    log(`Listening on ${iface.name} ${iface.ip} (mask ${iface.netmask})`);
    announce(l, 'startup / interface up');
  });
}

function refresh() {
  currentIfaces = getInterfaces();
  const liveKeys = new Set(currentIfaces.map((i) => i.key));

  // Drop listeners for interfaces that went away or changed address
  for (const key of [...listeners.keys()]) {
    if (!liveKeys.has(key)) closeListener(key, 'interface gone or IP changed');
  }

  for (const iface of currentIfaces) {
    const existing = listeners.get(iface.key);
    if (!existing) {
      openListener(iface);
      continue;
    }
    // Re-assert membership: Windows silently drops it when an adapter flaps.
    // Throws EADDRINUSE if we are still a member (normal) - then nothing to do.
    try {
      existing.socket.addMembership(MDNS_ADDR, iface.ip);
      log(`Rejoined multicast group on ${iface.name} ${iface.ip}`);
      announce(existing, 'membership restored');
    } catch { /* already a member */ }
  }

  if (currentIfaces.length === 0) log('No usable LAN interface found - waiting...');
}

// ── Main ──────────────────────────────────────────────────
console.log('DSA Payroll - mDNS Responder (multi-interface)');
console.log('===============================================');
console.log(`Domain      : ${DOMAIN}`);
console.log(`Preferred IP: ${PREFERRED || '(not set)'}`);
console.log('');

refresh();
setInterval(refresh, REFRESH_MS);

process.on('uncaughtException', (err) => {
  log('Uncaught exception:', err.message);
  process.exit(1);   // let WinSW restart us
});
const shutdown = () => {
  for (const key of [...listeners.keys()]) closeListener(key, 'shutdown');
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
