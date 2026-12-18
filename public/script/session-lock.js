/*
 * Lock screen for the payroll dashboard (replaces the inactivity logout).
 *
 * The screen locks after the idle time (the server's setting, GET
 * /api/session/status idleMinutes, 5 by default) or from the Lock Screen button in the
 * header. While locked the page underneath is hidden and inert but stays
 * loaded: the open section and any half-filled form are kept, and work already
 * running (reports, calculations, exports, polling) carries on. The server
 * refuses the session's other requests with 423 until it is unlocked
 * (lib/sessionLock.js); here new API requests simply wait for the unlock, and
 * one refused with 423 (or with an expired token) is sent again after it.
 *
 * Unlocking needs the user's own password, checked by the server. If the
 * 8-hour sign-in has expired meanwhile, the server renews it on unlock, so the
 * user carries on where they were. Sign Out is on the lock screen too. Every
 * open tab locks and unlocks together (localStorage).
 *
 *   window.SessionLock.lock("manual")   lock now
 *   window.SessionLock.isLocked()
 *   window.SessionLock.whenUnlocked()   promise
 */
(function () {
  "use strict";
  if (window.SessionLock) return;

  var LOCK_KEY = "payroll-session-lock"; // {state, reason, tag, at}
  var ACTIVE_KEY = "payroll-last-activity";
  var REASONS = {
    idle: "Locked after a period without activity",
    manual: "You locked this session",
    expired: "Your sign-in has expired. Enter your password to carry on where you left off.",
  };
  var ACTIVITY = ["pointerdown", "keydown", "wheel", "touchstart", "mousemove", "scroll"];
  var STATIC_FILE = /\.(html?|js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot|json|webmanifest)$/i;
  // same rule as lib/sessionLock.js allowedWhileLocked: reads of work already running
  var RUNNING_WORK_SEGMENT =
    /^(status|progress|result|results|download|downloads|job|jobs)$|(^|-)(status|progress)($|-)/i;
  var credLabel = "Password"; // what unlocks: the server can say "Password or account number"
  var ALWAYS_THROUGH = /^\/(api\/session\/|api\/users\/logout|auth\/users\/logout|async-jobs\/)/;

  var innerFetch = window.fetch.bind(window);
  var idleMs = 5 * 60 * 1000;
  var locked = false;
  var lastActive = Date.now();
  var lastShared = 0;
  var waiters = [];
  var staleTokens = {};
  var ui = null;
  var busy = false;
  var lastFocus = null;
  var hiddenNodes = [];
  var dialogWatch = null;
  var unlockCount = 0;

  // ── storage helpers ───────────────────────────────────────────────────────
  function sget(k) {
    try { return window.localStorage.getItem(k); } catch (_) { return null; }
  }
  function sset(k, v) {
    try {
      if (v === null) window.localStorage.removeItem(k);
      else window.localStorage.setItem(k, v);
    } catch (_) { /* storage off: this tab only */ }
  }
  function token() { return sget("token"); }
  function tokenTag(t) { return t ? String(t).slice(-24) : ""; }
  function payload() {
    try {
      var part = String(token() || "").split(".")[1];
      return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    } catch (_) { return {}; }
  }
  // where signing out ends up (as the dashboard's logout decides)
  function signInPage() {
    return sget("pre_login_token") ? "user-dashboard.html" : "personnel-login.html";
  }
  function readLockState() {
    try { return JSON.parse(sget(LOCK_KEY) || "null"); } catch (_) { return null; }
  }

  // ── requests ──────────────────────────────────────────────────────────────
  function urlOf(input) {
    try {
      var raw = typeof input === "string" ? input : input && input.url ? input.url : String(input);
      return new URL(raw, window.location.href);
    } catch (_) { return null; }
  }
  function methodOf(input, init) {
    return String((init && init.method) || (input && input.method) || "GET").toUpperCase();
  }
  function isApi(url, method) {
    if (!url || url.origin !== window.location.origin) return false;
    if (method === "GET" && STATIC_FILE.test(url.pathname)) return false;
    return true;
  }
  function passesWhileLocked(url, method) {
    if (ALWAYS_THROUGH.test(url.pathname)) return true;
    if (method !== "GET" && method !== "HEAD") return false;
    return url.pathname.split("/").filter(Boolean).some(function (s) {
      try { s = decodeURIComponent(s); } catch (_) { /* keep */ }
      return RUNNING_WORK_SEGMENT.test(s);
    });
  }

  // A token renewed on unlock replaces the old one in requests made with it
  // (sections often keep the token they read when they opened).
  function freshAuth(value) {
    var m = /^Bearer\s+(.+)$/i.exec(value || "");
    if (m && staleTokens[m[1]] && token()) return "Bearer " + token();
    return null;
  }
  function withFreshToken(input, init) {
    if (!Object.keys(staleTokens).length) return [input, init];
    var cur = token();
    if (typeof input === "string" && cur) {
      input = input.replace(/([?&]token=)([^&#]+)/, function (all, pre, t) {
        return staleTokens[decodeURIComponent(t)] ? pre + encodeURIComponent(cur) : all;
      });
    }
    if (init && init.headers) {
      var h = init.headers;
      if (typeof Headers !== "undefined" && h instanceof Headers) {
        var v = freshAuth(h.get("Authorization"));
        if (v) { h = new Headers(h); h.set("Authorization", v); init = Object.assign({}, init, { headers: h }); }
      } else if (Array.isArray(h)) {
        init = Object.assign({}, init, {
          headers: h.map(function (pair) {
            var nv = /^authorization$/i.test(pair[0]) && freshAuth(pair[1]);
            return nv ? [pair[0], nv] : pair;
          }),
        });
      } else if (typeof h === "object") {
        var copy = null;
        Object.keys(h).forEach(function (k) {
          var nv = /^authorization$/i.test(k) && freshAuth(h[k]);
          if (nv) { copy = copy || Object.assign({}, h); copy[k] = nv; }
        });
        if (copy) init = Object.assign({}, init, { headers: copy });
      }
    } else if (typeof Request !== "undefined" && input instanceof Request) {
      var rv = freshAuth(input.headers.get("Authorization"));
      if (rv) {
        var rh = new Headers(input.headers);
        rh.set("Authorization", rv);
        input = new Request(input, { headers: rh });
      }
    }
    return [input, init];
  }

  function bodyOf(res) {
    return res.clone().json().catch(function () { return {}; });
  }

  window.fetch = function (input, init) {
    var url = urlOf(input);
    var method = methodOf(input, init);
    if (!isApi(url, method)) return innerFetch(input, init);
    var through = passesWhileLocked(url, method);
    var spare = typeof Request !== "undefined" && input instanceof Request ? input.clone() : null;

    function send(attempt, req) {
      var start = locked && !through ? whenUnlocked() : Promise.resolve();
      var sentAt; // unlock count and token when the request left
      return start.then(function () {
        sentAt = { unlocks: unlockCount, token: token() };
        var args = withFreshToken(req, init);
        return innerFetch(args[0], args[1]);
      }).then(function (res) {
        if (through || attempt >= 3) return res;
        // An answer to a request sent before an unlock (or before the token
        // was renewed) is out of date: send it again, without locking again.
        var outdated = unlockCount !== sentAt.unlocks || token() !== sentAt.token;
        if (res.status === 423) {
          return bodyOf(res).then(function (b) {
            if (b.code !== "SESSION_LOCKED") return res;
            if (!outdated) lock(b.reason || "idle", { server: false });
            return send(attempt + 1, spare ? spare.clone() : req);
          });
        }
        if (res.status === 401) {
          return bodyOf(res).then(function (b) {
            if (!/expired/i.test(b.message || "")) return res;
            if (!outdated) lock("expired", { server: false });
            return send(attempt + 1, spare ? spare.clone() : req);
          });
        }
        return res;
      });
    }
    return send(0, input);
  };

  function api(path, body) {
    var headers = { "Content-Type": "application/json" };
    var t = token();
    if (t) headers.Authorization = "Bearer " + t;
    return innerFetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data || {} };
      });
    });
  }

  // ── the screen ────────────────────────────────────────────────────────────
  function themeColor() {
    var probe = document.createElement("span");
    probe.className = "text-navy";
    probe.style.display = "none";
    document.body.appendChild(probe);
    var c = getComputedStyle(probe).color;
    probe.remove();
    return c && c !== "rgb(0, 0, 0)" ? c : "rgb(30, 64, 175)";
  }

  function injectStyle() {
    if (document.getElementById("session-lock-style")) return;
    var css =
      "html.session-locked body>*:not(#session-lock){visibility:hidden!important}" +
      "html.session-locked,html.session-locked body{overflow:hidden!important;opacity:1!important}" +
      "#session-lock{position:fixed;inset:0;z-index:2147483000;display:none;align-items:center;justify-content:center;" +
      "width:auto;height:auto;max-width:none;max-height:none;margin:0;border:0;color:inherit;" +
      "padding:16px;overflow-y:auto;visibility:visible!important;opacity:1!important;" +
      "background:radial-gradient(60rem 40rem at 10% 0%,color-mix(in srgb,var(--sl-primary) 35%,transparent),transparent)," +
      "radial-gradient(40rem 30rem at 100% 100%,color-mix(in srgb,var(--sl-primary) 25%,transparent),transparent),rgba(15,23,42,.92);" +
      "-webkit-backdrop-filter:blur(16px);backdrop-filter:blur(16px);font-family:inherit}" +
      "html.session-locked #session-lock{display:flex}" +
      "#session-lock::backdrop{background:transparent}" +
      "#session-lock .sl-card{width:100%;max-width:24rem;background:#fff;color:#111827;border-radius:1rem;padding:1.5rem;" +
      "box-shadow:0 25px 50px -12px rgba(0,0,0,.45)}" +
      "#session-lock .sl-avatar{position:relative;width:5rem;height:5rem;margin:0 auto;border-radius:9999px;display:flex;align-items:center;" +
      "justify-content:center;font-size:1.75rem;font-weight:700;color:#fff;background:var(--sl-primary);box-shadow:0 0 0 4px #fff,0 4px 12px rgba(0,0,0,.2)}" +
      "#session-lock .sl-badge{position:absolute;right:-.25rem;bottom:-.25rem;width:2rem;height:2rem;border-radius:9999px;display:flex;" +
      "align-items:center;justify-content:center;font-size:.85rem;color:#fff;background:#111827;box-shadow:0 0 0 3px #fff}" +
      "#session-lock h2{margin:1rem 0 0;text-align:center;font-size:1.5rem;font-weight:700;color:var(--sl-primary)}" +
      "#session-lock .sl-reason{margin:.25rem 0 0;text-align:center;font-size:.875rem;color:#6b7280}" +
      "#session-lock .sl-name{margin:1rem 0 0;text-align:center;font-weight:600}" +
      "#session-lock .sl-id{text-align:center;font-size:.875rem;color:#6b7280}" +
      "#session-lock label{display:block;margin-top:1.25rem;font-size:.75rem;font-weight:600;color:#4b5563}" +
      "#session-lock .sl-field{position:relative;margin-top:.25rem}" +
      "#session-lock input{width:100%;box-sizing:border-box;border:1px solid #d1d5db;border-radius:.5rem;padding:.6rem 2.75rem .6rem .75rem;" +
      "font-size:.95rem;outline:none;background:#fff;color:#111827}" +
      "#session-lock input:focus{border-color:var(--sl-primary);box-shadow:0 0 0 3px color-mix(in srgb,var(--sl-primary) 20%,transparent)}" +
      "#session-lock input.sl-bad{border-color:#dc2626;box-shadow:0 0 0 3px rgba(220,38,38,.15)}" +
      "#session-lock .sl-eye{position:absolute;top:0;bottom:0;right:0;width:2.75rem;border:0;background:none;color:#6b7280;cursor:pointer}" +
      "#session-lock .sl-err{display:none;margin-top:.35rem;font-size:.8rem;font-weight:500;color:#dc2626}" +
      "#session-lock .sl-btn{display:flex;width:100%;align-items:center;justify-content:center;gap:.5rem;border:0;border-radius:.5rem;" +
      "padding:.65rem 1rem;font-size:.95rem;font-weight:600;cursor:pointer}" +
      "#session-lock .sl-unlock{margin-top:1.5rem;color:#fff;background:var(--sl-primary)}" +
      "#session-lock .sl-unlock:hover{filter:brightness(1.08)}#session-lock .sl-unlock:disabled{opacity:.6;cursor:wait}" +
      "#session-lock .sl-sep{height:1px;margin:1rem 0 .5rem;background:#e5e7eb}" +
      "#session-lock .sl-out{color:#dc2626;background:transparent}#session-lock .sl-out:hover{background:#fef2f2}" +
      "#session-lock .sl-shake{animation:sl-shake .35s}" +
      "@keyframes sl-shake{20%,60%{transform:translateX(-6px)}40%,80%{transform:translateX(6px)}}";
    var style = document.createElement("style");
    style.id = "session-lock-style";
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function initials(name) {
    var words = String(name || "").replace(/[^A-Za-z\s]/g, " ").trim().split(/\s+/).filter(Boolean);
    if (words.length > 1) words = words.slice(-2); // skip the rank
    return words.map(function (w) { return w[0]; }).join("").toUpperCase() || "?";
  }

  function build() {
    injectStyle();
    // A modal <dialog>: it goes in the browser's top layer, above any dialog a
    // section has open with showModal(). A plain overlay would be made inert by
    // such a dialog, and the password field could not be typed in.
    var root = document.createElement(typeof HTMLDialogElement === "function" ? "dialog" : "div");
    root.id = "session-lock";
    root.addEventListener("cancel", function (e) { e.preventDefault(); }); // Escape must not close it
    // Keys typed on the lock screen are its own: page shortcuts and section
    // key handlers listening on the document must not see or cancel them.
    ["keydown", "keypress", "keyup", "input", "paste"].forEach(function (type) {
      root.addEventListener(type, function (e) { e.stopPropagation(); });
    });
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", "sl-title");
    root.setAttribute("aria-describedby", "sl-reason");
    root.style.setProperty("--sl-primary", themeColor());
    root.innerHTML =
      '<form class="sl-card" novalidate autocomplete="on" data-unsaved-ignore>' +
      '<div class="sl-avatar"><span class="sl-initials"></span><span class="sl-badge"><i class="fas fa-lock"></i></span></div>' +
      '<h2 id="sl-title">Session Locked</h2>' +
      '<p id="sl-reason" class="sl-reason"></p>' +
      '<p class="sl-name"></p><p class="sl-id"></p>' +
      '<input type="text" name="username" autocomplete="username" hidden>' +
      '<label for="sl-pass" class="sl-pass-label">' + credLabel + '</label>' +
      '<div class="sl-field"><input id="sl-pass" type="password" name="password" autocomplete="current-password">' +
      '<button type="button" class="sl-eye" aria-label="Show password"><i class="fas fa-eye"></i></button></div>' +
      '<div class="sl-err" role="alert"></div>' +
      '<button type="submit" class="sl-btn sl-unlock"><i class="fas fa-lock-open"></i> Unlock</button>' +
      '<div class="sl-sep"></div>' +
      '<button type="button" class="sl-btn sl-out"><i class="fas fa-sign-out-alt"></i> Sign Out</button>' +
      "</form>";
    document.body.appendChild(root);
    var q = function (s) { return root.querySelector(s); };
    var parts = {
      root: root, card: q(".sl-card"), pass: q("#sl-pass"), err: q(".sl-err"), reason: q(".sl-reason"),
      label: q(".sl-pass-label"), name: q(".sl-name"), id: q(".sl-id"), initials: q(".sl-initials"), user: q('input[name="username"]'),
      submit: q(".sl-unlock"), out: q(".sl-out"), eye: q(".sl-eye"),
    };
    parts.eye.addEventListener("click", function () {
      var show = parts.pass.type === "password";
      parts.pass.type = show ? "text" : "password";
      parts.eye.setAttribute("aria-label", show ? "Hide password" : "Show password");
      parts.eye.innerHTML = '<i class="fas ' + (show ? "fa-eye-slash" : "fa-eye") + '"></i>';
      parts.pass.focus();
    });
    parts.pass.addEventListener("input", function () { clearError(); });
    parts.card.addEventListener("submit", function (e) { e.preventDefault(); tryUnlock(); });
    parts.out.addEventListener("click", signOut);
    return parts;
  }

  function fillUser() {
    var p = payload();
    var name = p.full_name || sget("full_name") || p.name || "";
    ui.name.textContent = name;
    ui.id.textContent = p.user_id ? "Service No. " + p.user_id : "";
    ui.user.value = p.user_id || "";
    ui.initials.textContent = initials(p.name || name);
  }

  function clearError() {
    ui.err.style.display = "none";
    ui.pass.classList.remove("sl-bad");
  }
  function showError(text) {
    ui.err.textContent = text;
    ui.err.style.display = "block";
    ui.pass.classList.add("sl-bad");
    ui.card.classList.remove("sl-shake");
    void ui.card.offsetWidth;
    ui.card.classList.add("sl-shake");
    ui.pass.select();
  }

  // Opens the lock as the topmost modal dialog (again, if a section opened its
  // own dialog after it).
  function raise() {
    var root = ui && ui.root;
    if (!root || typeof root.showModal !== "function" || !locked) return;
    try {
      if (root.open) root.close();
      root.showModal();
    } catch (_) { /* not connected yet */ }
  }
  function lower() {
    var root = ui && ui.root;
    if (root && root.open && typeof root.close === "function") root.close();
  }

  function setInert(on) {
    if (on && hiddenNodes.length) return; // already hidden: keep the list to restore
    if (on) {
      hiddenNodes = Array.prototype.filter.call(document.body.children, function (n) {
        return n.id !== "session-lock" && !n.inert && n.tagName !== "SCRIPT" && n.tagName !== "STYLE";
      });
      hiddenNodes.forEach(function (n) { n.inert = true; n.setAttribute("aria-hidden", "true"); });
    } else {
      hiddenNodes.forEach(function (n) { n.inert = false; n.removeAttribute("aria-hidden"); });
      hiddenNodes = [];
    }
  }

  var focusGuard = null;
  function show(reason) {
    document.documentElement.classList.add("session-locked");
    if (!document.body) return; // built at DOMContentLoaded
    if (!ui) ui = build();
    lastFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
    if (lastFocus && lastFocus.blur) lastFocus.blur();
    fillUser();
    ui.reason.textContent = REASONS[reason] || REASONS.idle;
    var already = !!(ui.root && ui.root.open);
    if (!already) ui.pass.value = ""; // showing it again must not wipe what is being typed
    ui.submit.disabled = false;
    clearError();
    setInert(true);
    raise();
    if (!dialogWatch && window.MutationObserver) {
      dialogWatch = new MutationObserver(function (list) {
        if (!locked) return;
        for (var i = 0; i < list.length; i++) {
          var t = list[i].target;
          if (t !== ui.root && t.tagName === "DIALOG" && t.open) { raise(); ui.pass.focus(); return; }
        }
      });
      dialogWatch.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] });
    }
    if (!focusGuard) {
      // nothing on the page may take the keyboard away from the password field
      focusGuard = function (e) {
        if (!locked || !ui || !ui.root) return;
        if (!ui.root.contains(e.target)) {
          e.stopPropagation();
          setTimeout(function () { if (locked && !ui.root.contains(document.activeElement)) ui.pass.focus(); }, 0);
        }
      };
      document.addEventListener("focusin", focusGuard, true);
      // window capture runs before any page handler on the document
      ["keydown", "keypress", "keyup", "beforeinput", "input"].forEach(function (type) {
        window.addEventListener(type, function (e) {
          if (locked && ui && ui.root && ui.root.contains(e.target)) e.stopImmediatePropagation();
        }, true);
      });
    }
    if (!already || document.activeElement !== ui.pass) setTimeout(function () { if (locked && !ui.root.contains(document.activeElement)) ui.pass.focus(); }, 50);
  }

  function hide() {
    document.documentElement.classList.remove("session-locked");
    lower();
    setInert(false);
    if (lastFocus && document.contains(lastFocus) && lastFocus.focus) {
      try { lastFocus.focus({ preventScroll: true }); } catch (_) { /* gone */ }
    }
    lastFocus = null;
  }

  /**
   * Locks this tab. server: tell the server (false when it already knows or
   * the token itself is refused). announce: tell the other tabs.
   */
  function lock(reason, opts) {
    opts = opts || {};
    var why = REASONS[reason] ? reason : "manual";
    if (locked) {
      if (why === "expired" && ui) ui.reason.textContent = REASONS.expired;
      return;
    }
    locked = true;
    show(why);
    if (opts.announce !== false) {
      sset(LOCK_KEY, JSON.stringify({ state: "locked", reason: why, tag: tokenTag(token()), at: Date.now() }));
    }
    if (opts.server !== false && why !== "expired") {
      api("/api/session/lock", { reason: why }).catch(function () { /* locked here either way */ });
    }
  }

  function unlocked(opts) {
    if (!locked) return;
    locked = false;
    unlockCount++;
    lastActive = Date.now();
    hide();
    if (!opts || opts.announce !== false) {
      sset(LOCK_KEY, JSON.stringify({ state: "unlocked", tag: tokenTag(token()), at: Date.now() }));
      shareActivity(true);
    }
    var list = waiters;
    waiters = [];
    list.forEach(function (resolve) { resolve(); });
  }

  function whenUnlocked() {
    if (!locked) return Promise.resolve();
    return new Promise(function (resolve) { waiters.push(resolve); });
  }

  function tryUnlock() {
    if (busy) return;
    var password = ui.pass.value;
    if (!password) { showError("Enter your password"); return; }
    busy = true;
    ui.submit.disabled = true;
    var before = token();
    api("/api/session/unlock", { password: password })
      .then(function (r) {
        if (r.ok) {
          if (r.data.token && r.data.token !== before) {
            if (before) staleTokens[before] = true;
            sset("token", r.data.token);
          }
          unlocked();
          return;
        }
        if (r.status === 401) {
          showError(r.data.message || "Your session has ended. Please sign in again.");
          setTimeout(signOut, 2500);
          return;
        }
        showError(r.data.message || "Could not unlock. Try again.");
      })
      .catch(function () { showError("Could not reach the server. Check the connection and try again."); })
      .then(function () { busy = false; ui.submit.disabled = false; });
  }

  function signOut() {
    window.SessionLock.signingOut = true;
    sset(LOCK_KEY, JSON.stringify({ state: "signed-out", at: Date.now() }));
    var out = window.logout || (window.authService && window.authService.logout.bind(window.authService));
    if (typeof out === "function") {
      Promise.resolve().then(out).catch(function () { window.location.href = signInPage(); });
    } else {
      window.location.href = signInPage();
    }
  }

  // ── idle time, shared by the tabs ─────────────────────────────────────────
  function shareActivity(force) {
    var now = Date.now();
    if (force || now - lastShared > 5000) {
      lastShared = now;
      sset(ACTIVE_KEY, String(now));
    }
  }
  function onActivity() {
    if (locked) return;
    lastActive = Date.now();
    shareActivity(false);
  }
  function idleFor() {
    var shared = Number(sget(ACTIVE_KEY)) || 0;
    return Date.now() - Math.max(lastActive, shared);
  }

  function onStorage(e) {
    // another tab renewed the token on unlock: requests still made with the
    // old one (kept by a section) get the new one here too
    if (e.key === "token" && e.oldValue && e.newValue && e.oldValue !== e.newValue) {
      staleTokens[e.oldValue] = true;
    }
    if (e.key === null) {
      // another tab signed out (localStorage cleared)
      if (locked && !token()) window.location.href = signInPage();
      return;
    }
    if (e.key !== LOCK_KEY || !e.newValue) return;
    var s = null;
    try { s = JSON.parse(e.newValue); } catch (_) { return; }
    if (!s) return;
    if (s.state === "locked") lock(s.reason, { server: false, announce: false });
    else if (s.state === "unlocked") unlocked({ announce: false });
    else if (s.state === "signed-out" && locked) window.location.href = signInPage();
  }

  // ── menu entries ──────────────────────────────────────────────────────────
  function addMenuItems() {
    var profile = document.querySelector('header button[aria-label="Settings"]');
    var group = profile && profile.closest(".group");
    if (group && !document.getElementById("lockScreenBtn")) {
      var g = document.createElement("div");
      g.className = "relative group";
      g.innerHTML =
        '<button id="lockScreenBtn" type="button" class="text-2xl font-black text-navy select-none cursor-pointer" aria-label="Lock Screen" title="Lock Screen">' +
        '<i class="fas fa-lock mr-2"></i></button>' +
        '<button type="button" class="absolute top-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block text-navy font-bold px-2 py-1 rounded shadow whitespace-nowrap" tabindex="-1">Lock Screen</button>';
      g.querySelectorAll("button").forEach(function (b) {
        b.addEventListener("click", function () { lock("manual"); });
      });
      group.parentNode.insertBefore(g, group.nextSibling);
    }
  }

  // ── start ─────────────────────────────────────────────────────────────────
  function start() {
    if (!token()) return;
    // a reload while locked stays locked
    var s = readLockState();
    if (s && s.state === "locked" && s.tag === tokenTag(token())) {
      lock(s.reason, { server: false, announce: false });
    }
    function ready() {
      addMenuItems();
      if (locked) show(readLockState() ? readLockState().reason : "idle");
      ACTIVITY.forEach(function (ev) {
        window.addEventListener(ev, onActivity, { passive: true, capture: true });
      });
      window.addEventListener("storage", onStorage);
      setInterval(function () {
        if (!locked && idleFor() >= idleMs) lock("idle");
      }, 1000);
      api("/api/session/status")
        .then(function (r) {
          if (!r.ok) return;
          var m = Number(r.data.idleMinutes);
          if (Number.isFinite(m) && m > 0) idleMs = m * 60 * 1000;
          // DIA/DSA sign in with a password or the bank account number; say so on the lock screen
          if (r.data.credentialLabel) {
            credLabel = String(r.data.credentialLabel);
            if (ui && ui.label) ui.label.textContent = credLabel;
          }
          if (r.data.locked) lock(r.data.reason || "idle", { server: false });
        })
        .catch(function () { /* keep the default */ });
    }
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ready);
    else ready();
  }

  window.SessionLock = {
    lock: function (reason) { lock(reason || "manual"); },
    isLocked: function () { return locked; },
    whenUnlocked: whenUnlocked,
    signingOut: false,
  };
  start();
})();
