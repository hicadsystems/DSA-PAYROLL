// ============================================================================
// controllers/helpers/companySettings.js
//
// ONE place that answers "who is the agency?" for every PDF, Excel export,
// page header, login screen and e-mail. The source of truth is the Company
// Profile (master table py_paysystem). Values are cached and the cache is
// cleared whenever the profile is saved (routes/administration/companyProfile.js)
// or the processing period moves (syncProcessPeriod).
//
// If the table is empty, unreachable or a field is blank, the values below
// (and public/photos/logo.png) are used, so a report never comes out blank.
//
//   const companySettings = require("../helpers/companySettings");
//   const p = await companySettings.getProfile();
//   p.name, p.address, p.logo (data URL), p.logoBuffer, p.logoExtension, p.code
//
//   // Handlebars templates get these keys automatically (see
//   // reportsFallbackController.generatePDFWithFallback):
//   //   {{@root.companyName}}  {{@root.companyAddress}}  {{{@root.logoDataUrl}}}
// ============================================================================

const fs = require("fs");
const path = require("path");
const pool = require("../../config/db");

// Fallbacks used only when the Company Profile has no value.
const DEFAULT_NAME = "DEFENCE SPACE ADMINISTRATION";
const DEFAULT_ADDRESS = "OBASANJO SPACE CENTRE, ABUJA";
const DEFAULT_CODE = "DSA";
const DEFAULT_LOGO_PATH = path.join(__dirname, "../../public/photos/logo.png");

const CACHE_TTL_MS = 5 * 60 * 1000; // also cleared explicitly on save
const ERROR_RETRY_MS = 15 * 1000; // after a failed read, retry soon

const MIME_EXT = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

function sniffMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  const head = buf.toString("utf8", 0, Math.min(buf.length, 256)).trim().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  return null;
}

/**
 * company_image has been stored in several shapes over time: a data URL, a
 * bare base64 string, raw image bytes (BLOB) or the base64 text inside a BLOB.
 * Returns { buffer, mime } or null when nothing usable is stored.
 */
function decodeStoredImage(value) {
  if (value == null) return null;

  let text = null;
  if (Buffer.isBuffer(value)) {
    if (value.length === 0) return null;
    const mime = sniffMime(value);
    if (mime) return { buffer: value, mime };
    text = value.toString("utf8");
  } else if (typeof value === "object" && value.type === "Buffer" && Array.isArray(value.data)) {
    return decodeStoredImage(Buffer.from(value.data));
  } else if (typeof value === "string") {
    text = value;
  } else {
    return null;
  }

  text = text.trim();
  if (!text) return null;

  let base64 = text;
  let declaredMime = null;
  const m = text.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (m) {
    declaredMime = m[1] || null;
    base64 = m[3];
  }
  base64 = base64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(base64)) return null;

  const buffer = Buffer.from(base64, "base64");
  if (!buffer.length) return null;
  const mime = sniffMime(buffer) || (declaredMime && MIME_EXT[declaredMime] ? declaredMime : null);
  if (!mime) return null;
  return { buffer, mime };
}

let fileLogoCache = null;
function readDefaultLogo() {
  if (fileLogoCache) return fileLogoCache;
  try {
    const buffer = fs.readFileSync(DEFAULT_LOGO_PATH);
    fileLogoCache = { buffer, mime: sniffMime(buffer) || "image/png" };
  } catch (e) {
    fileLogoCache = { buffer: null, mime: null };
  }
  return fileLogoCache;
}

// Master-table name qualified with the master database, so the query is right
// whichever database a pooled connection was last switched to.
function masterTable(name) {
  let db = null;
  try {
    db = typeof pool.getMasterDb === "function" ? pool.getMasterDb() : null;
  } catch (e) {
    db = null;
  }
  return db && /^[A-Za-z0-9_$]+$/.test(db) ? `${db}.${name}` : name;
}

function clean(v) {
  if (v == null) return "";
  return String(v).replace(/\s+/g, " ").trim();
}

function buildProfile(row) {
  row = row || {};
  const stored = decodeStoredImage(row.company_image);
  const logoSource = stored || readDefaultLogo();
  const logoBuffer = logoSource.buffer || null;
  const logoMime = logoSource.mime || null;
  const logo = logoBuffer ? `data:${logoMime};base64,${logoBuffer.toString("base64")}` : "";

  // Address may be typed on several lines in the profile; reports show it on
  // one line, some headers want the lines.
  const rawAddress = row.Address == null ? "" : String(row.Address);
  const addressLines = rawAddress
    .split(/\r?\n/)
    .map((l) => clean(l))
    .filter(Boolean);
  const address = addressLines.length ? addressLines.join(", ") : DEFAULT_ADDRESS;

  const name = clean(row.comp_name) || DEFAULT_NAME;
  const code = clean(row.comp_code) || DEFAULT_CODE;
  const processYear = row.Processyear != null && row.Processyear !== "" ? Number(row.Processyear) : null;
  const processMonth = row.processmonth != null && row.processmonth !== "" ? Number(row.processmonth) : null;

  const logoVersion = logoBuffer
    ? require("crypto").createHash("md5").update(logoBuffer).digest("hex").slice(0, 10)
    : "none";

  return {
    id: row.Id != null ? row.Id : null,
    code,
    name,
    address,
    addressLines: addressLines.length ? addressLines : [DEFAULT_ADDRESS],
    town: clean(row.town),
    state: clean(row.state),
    lg: clean(row.lg),
    email: clean(row.email),
    tel: clean(row.tel),
    box: clean(row.box),
    processYear: Number.isFinite(processYear) ? processYear : null,
    processMonth: Number.isFinite(processMonth) ? processMonth : null,
    logo,
    logoBuffer,
    logoMime,
    logoExtension: MIME_EXT[logoMime] || "png",
    logoVersion,
    hasCustomLogo: !!stored,
    isFallback: !row || row.Id == null,

    // Legacy keys: templates and controllers already use these names.
    companyName: name,
    companyAddress: address,
    logoDataUrl: logo,
  };
}

class CompanySettingsHelper {
  constructor() {
    this._profile = null;
    this._expires = 0;
    this._inflight = null;
    this.DEFAULT_NAME = DEFAULT_NAME;
    this.DEFAULT_ADDRESS = DEFAULT_ADDRESS;
    this.DEFAULT_CODE = DEFAULT_CODE;
  }

  async _load() {
    try {
      // rawQuery + a qualified table name: works with or without a logged-in
      // session (login page, e-mails, background jobs).
      const [rows] = await pool.rawQuery(`SELECT * FROM ${masterTable("py_paysystem")} ORDER BY Id LIMIT 1`);
      const profile = buildProfile(rows && rows[0]);
      this._profile = profile;
      this._expires = Date.now() + CACHE_TTL_MS;
      return profile;
    } catch (error) {
      console.error("Company profile: could not read py_paysystem, using defaults:", error.message);
      const profile = this._profile || buildProfile(null);
      this._profile = profile;
      this._expires = Date.now() + ERROR_RETRY_MS;
      return profile;
    }
  }

  /**
   * Full company profile (cached).
   * @returns {Promise<{id, code, name, address, addressLines, logo, logoBuffer,
   *   logoMime, logoExtension, processYear, processMonth, companyName,
   *   companyAddress, logoDataUrl, ...}>}
   */
  async getProfile() {
    if (this._profile && Date.now() < this._expires) return this._profile;
    if (!this._inflight) {
      this._inflight = this._load().finally(() => {
        this._inflight = null;
      });
    }
    return this._inflight;
  }

  /**
   * Last known profile without waiting (defaults until the first read).
   * Use only where code cannot be async; it also starts a refresh.
   */
  getProfileSync() {
    if (!this._profile || Date.now() >= this._expires) this.getProfile().catch(() => {});
    return this._profile || buildProfile(null);
  }

  /** Keys every Handlebars report template can use. */
  async getTemplateFields() {
    const p = await this.getProfile();
    return {
      companyName: p.name,
      companyAddress: p.address,
      companyAddressLines: p.addressLines,
      companyCode: p.code,
      companyNameUpper: p.name.toUpperCase(),
      logoDataUrl: p.logo,
    };
  }

  /** Legacy shape: { logoDataUrl, companyName, companyAddress }. */
  async getSettings() {
    const p = await this.getProfile();
    return { logoDataUrl: p.logo, companyName: p.name, companyAddress: p.address };
  }

  /**
   * Legacy name kept for the ~30 callers. The path argument is ignored: the
   * logo now comes from the Company Profile, with public/photos/logo.png as
   * the fallback.
   */
  async getSettingsFromFile() {
    return this.getSettings();
  }

  /** Clear the cache (called after the profile or the period is saved). */
  clearCache() {
    this._profile = null;
    this._expires = 0;
  }

  /**
   * Keep the profile's processing month/year equal to the payroll period
   * (py_stdrate BT05). Never throws: a failure here must not undo a month-end.
   */
  async syncProcessPeriod(year, month) {
    const y = parseInt(year, 10);
    const m = parseInt(month, 10);
    if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return false;
    try {
      await pool.rawQuery(`UPDATE ${masterTable("py_paysystem")} SET Processyear = ?, processmonth = ?`, [y, m]);
      this.clearCache();
      return true;
    } catch (error) {
      console.error("Company profile: could not sync processing period:", error.message);
      return false;
    }
  }

  _getDefaults() {
    const p = buildProfile(null);
    return { logoDataUrl: p.logo, companyName: p.name, companyAddress: p.address };
  }
}

const instance = new CompanySettingsHelper();
instance._decodeStoredImage = decodeStoredImage; // exported for tests
instance._buildProfile = buildProfile;
instance.masterTable = masterTable;
module.exports = instance;
