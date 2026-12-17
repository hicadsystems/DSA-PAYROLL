/**
 * public/script/company-branding.js
 *
 * Fills the agency name, address and logo on any page from the Company
 * Profile (GET /company/branding, no login needed), so a change on the
 * Company Profile page shows everywhere without editing HTML.
 *
 * Mark elements in HTML:
 *   <span data-company-name>Fallback name</span>
 *   <span data-company-address>Fallback address</span>
 *   <span data-company-code>NAVY</span>
 *   <img src="photos/logo.png" data-company-logo alt="logo">
 *   <html data-company-title="{code} Payroll">      (optional page title)
 *
 * The HTML text/src stays as the fallback when the server cannot be reached.
 * Sections loaded later into the page are filled automatically.
 *
 * Script use:
 *   const b = await CompanyBranding.get();  // {name, address, code, logoUrl, ...}
 *   CompanyBranding.refresh();              // after saving the profile
 */
(function (global) {
  "use strict";
  if (global.CompanyBranding) return;

  var ENDPOINT = "/company/branding";
  var STORE_KEY = "companyBranding.v1";
  var current = null;
  var pending = null;

  function readStore() {
    try {
      var raw = global.localStorage && global.localStorage.getItem(STORE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }
  function writeStore(data) {
    try {
      if (global.localStorage) global.localStorage.setItem(STORE_KEY, JSON.stringify(data));
    } catch (e) {}
  }

  function setText(el, value) {
    if (value && el.textContent !== value) el.textContent = value;
  }

  function apply(root) {
    var b = current;
    if (!b) return;
    root = root || document;
    if (!root.querySelectorAll) return;

    var each = function (sel, fn) {
      if (root.matches && root.matches(sel)) fn(root);
      Array.prototype.forEach.call(root.querySelectorAll(sel), fn);
    };

    each("[data-company-name]", function (el) {
      setText(el, el.hasAttribute("data-uppercase") ? String(b.name || "").toUpperCase() : b.name);
    });
    each("[data-company-address]", function (el) { setText(el, b.address); });
    each("[data-company-code]", function (el) { setText(el, b.code); });
    each("img[data-company-logo]", function (el) {
      if (!b.logoUrl) return;
      if (!el.getAttribute("data-fallback-src")) {
        el.setAttribute("data-fallback-src", el.getAttribute("src") || "");
        el.addEventListener("error", function onErr() {
          var fb = el.getAttribute("data-fallback-src");
          el.removeEventListener("error", onErr);
          if (fb && el.getAttribute("src") !== fb) el.setAttribute("src", fb);
        });
      }
      if (el.getAttribute("src") !== b.logoUrl) el.setAttribute("src", b.logoUrl);
      if (b.name) el.setAttribute("alt", b.name + " logo");
    });

    var tpl = document.documentElement.getAttribute("data-company-title");
    if (tpl && root === document) {
      document.title = tpl.replace("{code}", b.code || "").replace("{name}", b.name || "");
    }
  }

  function load(force) {
    if (pending && !force) return pending;
    pending = fetch(ENDPOINT, { credentials: "same-origin", cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (json) {
        if (json && json.success && json.data) {
          current = json.data;
          writeStore(current);
          apply(document);
        }
        return current;
      })
      .catch(function () { return current; });
    return pending;
  }

  function get() {
    return current ? Promise.resolve(current) : load();
  }

  function refresh() {
    return load(true);
  }

  // Show the last known values at once (no flash), then confirm with the server.
  current = readStore();

  function start() {
    apply(document);
    load();
    if (global.MutationObserver && document.body) {
      new MutationObserver(function (mutations) {
        if (!current) return;
        for (var i = 0; i < mutations.length; i++) {
          var added = mutations[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            if (added[j].nodeType === 1) apply(added[j]);
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  global.CompanyBranding = { get: get, refresh: refresh, apply: apply, current: function () { return current; } };
})(window);
