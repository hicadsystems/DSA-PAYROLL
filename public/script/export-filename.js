/**
 * public/script/export-filename.js
 *
 * ONE rule for the name of every downloaded file (PDF / Excel / CSV / ZIP):
 *
 *   <report>_<payroll class>_<filter>-<value>..._<month>.<ext>
 *   e.g. control_sheet_Officers_Location-Abuja_Nov-2026.pdf
 *
 * The same file is loaded by the browser (<script src="script/export-filename.js">)
 * and by the server (controllers/helpers/exportFilename.js requires it), so a
 * name built on either side is identical.
 *
 *   ExportFilename.build({
 *     report: "control_sheet",              // required, snake_case
 *     payrollClass: "OFFICERS",             // optional
 *     filters: { Location: "Abuja", Bank: "" },   // empty / "All" values are skipped
 *     period: { year: 2026, month: 11 },    // or "202611", "2026-11", Date,
 *                                           //    { from: ..., to: ... }
 *     ext: "pdf",
 *   });
 *
 * Browser only:
 *   ExportFilename.fromResponse(response, opts)  // server's Content-Disposition name
 *                                                // first, else build(opts)
 *   ExportFilename.payrollClass()                // class shown in the page header
 *   ExportFilename.download(blob, filename)      // save a Blob under that name
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (typeof window !== "undefined") {
    if (!window.ExportFilename) window.ExportFilename = api;
  }
})(this, function () {
  "use strict";

  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var MAX_BASE = 120; // characters before the extension
  var MAX_VALUE = 24; // per filter value / class
  var EMPTY = /^(|all|\*|any|none|null|undefined|-|all\s+\w+|select.*|--.*)$/i;

  function ascii(s) {
    s = String(s == null ? "" : s);
    if (s.normalize) s = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
    return s.replace(/&/g, " and ");
  }

  // Words inside one part are joined with "-", parts are joined with "_".
  function token(value, max) {
    var t = ascii(value)
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (max && t.length > max) t = t.slice(0, max).replace(/-+$/g, "");
    return t;
  }

  function reportToken(value) {
    return ascii(value)
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^[_-]+|[_-]+$/g, "")
      .slice(0, 40);
  }

  // "OFFICERS" -> "Officers", "RATINGS A" -> "Ratings-A"; mixed case kept.
  function classToken(value) {
    var s = String(value == null ? "" : value).trim();
    if (!s) return "";
    if (s === s.toUpperCase() || s === s.toLowerCase()) {
      s = s.toLowerCase().replace(/(^|[\s_-])([a-z])/g, function (m, sep, c) {
        return sep + c.toUpperCase();
      });
    }
    return token(s, MAX_VALUE);
  }

  function isEmpty(v) {
    if (v == null) return true;
    if (Array.isArray(v)) return v.length === 0;
    return EMPTY.test(String(v).trim());
  }

  function monthIndex(m) {
    if (m == null || m === "") return -1;
    if (typeof m === "number" || /^\d+$/.test(String(m).trim())) {
      var n = parseInt(m, 10);
      return n >= 1 && n <= 12 ? n - 1 : -1;
    }
    var s = String(m).trim().slice(0, 3).toLowerCase();
    for (var i = 0; i < 12; i++) if (MONTHS[i].toLowerCase() === s) return i;
    return -1;
  }

  function onePeriod(p) {
    if (p == null || p === "") return "";
    if (p instanceof Date && !isNaN(p)) return MONTHS[p.getMonth()] + "-" + p.getFullYear();
    if (typeof p === "object") {
      var y = p.year != null ? p.year : p.Year != null ? p.Year : p.ord;
      var m = p.month != null ? p.month : p.Month != null ? p.Month : p.mth;
      var mi = monthIndex(m);
      if (y && mi >= 0) return MONTHS[mi] + "-" + String(y).trim();
      if (y) return token(y);
      if (mi >= 0) return MONTHS[mi];
      return "";
    }
    var s = String(p).trim();
    var r;
    if ((r = s.match(/^(\d{4})[-\/. ]?(\d{1,2})$/)) && monthIndex(r[2]) >= 0) return MONTHS[monthIndex(r[2])] + "-" + r[1];
    if ((r = s.match(/^(\d{1,2})[-\/. ](\d{4})$/)) && monthIndex(r[1]) >= 0) return MONTHS[monthIndex(r[1])] + "-" + r[2];
    if ((r = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) return MONTHS[monthIndex(r[2])] + "-" + r[1];
    if ((r = s.match(/^([A-Za-z]{3,9})[-\s,_]*(\d{4})$/)) && monthIndex(r[1]) >= 0) return MONTHS[monthIndex(r[1])] + "-" + r[2];
    if ((r = s.match(/^(\d{4})[-\s,_]*([A-Za-z]{3,9})$/)) && monthIndex(r[2]) >= 0) return MONTHS[monthIndex(r[2])] + "-" + r[1];
    return token(s, MAX_VALUE);
  }

  /** {year,month} | "202611" | "2026-11" | "Nov 2026" | Date | {from,to} -> "Nov-2026" */
  function formatPeriod(p) {
    if (p && typeof p === "object" && !(p instanceof Date) && ("from" in p || "to" in p)) {
      var a = onePeriod(p.from);
      var b = onePeriod(p.to);
      if (a && b && a !== b) return a + "_to_" + b;
      return a || b;
    }
    return onePeriod(p);
  }

  function filterParts(filters) {
    var out = [];
    if (!filters) return out;
    var pairs = Array.isArray(filters)
      ? filters
      : Object.keys(filters).map(function (k) { return [k, filters[k]]; });
    pairs.forEach(function (pair) {
      var key, val;
      if (Array.isArray(pair)) { key = pair[0]; val = pair[1]; }
      else { key = ""; val = pair; }
      if (Array.isArray(val)) val = val.filter(function (v) { return !isEmpty(v); }).join("+");
      if (isEmpty(val)) return;
      var v = token(val, MAX_VALUE);
      if (!v) return;
      var k = token(key, 16);
      out.push(k ? k + "-" + v : v);
    });
    return out;
  }

  function extToken(ext) {
    var e = String(ext || "").replace(/^\./, "").toLowerCase();
    if (e === "excel") e = "xlsx";
    return e.replace(/[^a-z0-9]/g, "");
  }

  function build(opts) {
    opts = opts || {};
    var report = reportToken(opts.report || "report") || "report";
    var cls = classToken(opts.payrollClass);
    var filters = filterParts(opts.filters);
    var period = formatPeriod(opts.period);
    var ext = extToken(opts.ext);

    var head = [report];
    if (cls) head.push(cls);
    var tail = period ? [period] : [];

    var base = head.concat(filters, tail).join("_");
    while (base.length > MAX_BASE && filters.length) {
      filters.pop();
      base = head.concat(filters, tail).join("_");
    }
    if (base.length > MAX_BASE) base = base.slice(0, MAX_BASE).replace(/[_-]+$/g, "");
    return ext ? base + "." + ext : base;
  }

  /** Name sent by the server in Content-Disposition, or null. */
  function nameFromDisposition(cd) {
    if (!cd) return null;
    var star = cd.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
    if (star) {
      try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, "")); } catch (e) {}
    }
    var plain = cd.match(/filename\s*=\s*"([^"]+)"/) || cd.match(/filename\s*=\s*([^;]+)/);
    return plain ? plain[1].trim() : null;
  }

  var api = {
    build: build,
    formatPeriod: formatPeriod,
    nameFromDisposition: nameFromDisposition,
    _token: token,
  };

  if (typeof window !== "undefined") {
    api.payrollClass = function () {
      var el = document.getElementById("payrollClassName");
      var t = el && el.textContent ? el.textContent.trim() : "";
      if (t && !/^loading/i.test(t)) return t;
      try {
        return localStorage.getItem("currentClassName") || "";
      } catch (e) {
        return "";
      }
    };

    /** Prefer the server's name; otherwise build one from opts. */
    api.fromResponse = function (response, opts) {
      var cd = response && response.headers && response.headers.get
        ? response.headers.get("Content-Disposition")
        : null;
      var name = nameFromDisposition(cd);
      if (name) return name;
      opts = opts || {};
      if (opts.payrollClass == null) opts.payrollClass = api.payrollClass();
      return build(opts);
    };

    api.download = function (blob, filename) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    };
  }

  return api;
});
