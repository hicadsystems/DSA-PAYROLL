/*
 * Unsaved-changes warning for the dashboard's create/edit forms.
 *
 * Any form in a section becomes "dirty" when the user types or picks
 * something in it. Leaving the section (sidebar, quick access, back button,
 * Dashboard), signing out or closing/refreshing the tab then asks first, in
 * the dashboard's modal style (the browser's own prompt for close/refresh).
 * A successful save (a POST/PUT/PATCH/DELETE that succeeds after the user
 * pressed the form's save button) or a reset makes the form clean again.
 *
 * Not tracked:
 *   - search, filter and report forms: a form or field whose id, name, class,
 *     placeholder or label says search/filter/report/print/export, type=search,
 *     and forms whose buttons only generate, print, export, view or search;
 *   - fields outside a <form> unless their part of the page has a save button;
 *   - anything with data-unsaved-ignore on it or on a parent (opt-out), while
 *     data-unsaved-track on a form forces tracking;
 *   - the lock screen (and nothing is asked while the session is locked).
 *
 *   window.UnsavedChanges.isDirty()
 *   window.UnsavedChanges.markClean([element])   after a save done another way
 *   window.UnsavedChanges.confirmLeave()         promise of true/false
 */
(function () {
  "use strict";
  if (window.UnsavedChanges) return;

  var FIELDS = "input, select, textarea, [contenteditable='true']";
  var NOT_DATA = /^(button|submit|reset|image|search|hidden)$/i;
  var FILTER_WORDS = /search|filter|query|keyword|lookup|per[-_ ]?page|page[-_ ]?size|sort|report|print|export|listing/i;
  var SAVE_WORDS = /\b(save|update|create|add|submit|apply|register|upload|import|post|confirm|set ?up|change|edit)\b/i;
  var REPORT_WORDS = /\b(generate|print|export|preview|view|download|report|search|filter|show|find|load|run|calculate|process|lookup)\b/i;
  var DISCARD_WORDS = /\b(cancel|close|discard)\b|cancel-?btn|close-?btn/i;
  var CANCEL_WORDS = /\b(cancel|close|reset|clear|back|delete|remove)\b/i;
  var SAVE_WINDOW_MS = 2 * 60 * 1000;
  var USER_EVENT_MS = 1500;

  var dirty = new Set(); // scopes (forms, or the part of the page with a save button)
  var pending = null; // { scope, at } after the user pressed save
  var lastUser = { node: null, owner: null, at: 0 };
  var leaving = false; // the user agreed to leave: no second question
  var bypassOnce = false; // the page already asked (edit-mode warning)

  function ignored(el) {
    return !!(el && el.closest && el.closest("[data-unsaved-ignore], #session-lock"));
  }
  function words(el) {
    if (!el || !el.getAttribute) return "";
    return [el.id, el.getAttribute("name"), el.getAttribute("class"), el.getAttribute("placeholder"),
      el.getAttribute("aria-label"), el.getAttribute("role")].join(" ");
  }
  function buttonText(b) {
    return (b.textContent || b.value || b.getAttribute("aria-label") || b.title || "").trim();
  }
  function buttonsIn(scope) {
    return Array.prototype.slice.call(
      scope.querySelectorAll("button, input[type=submit], input[type=button], a.btn, [role=button]"),
    );
  }
  function isSaveButton(b) {
    var t = buttonText(b);
    return SAVE_WORDS.test(t) && !CANCEL_WORDS.test(t) && !REPORT_WORDS.test(t);
  }

  /** A form that only filters, searches or produces a report is not tracked. */
  function trackedForm(form) {
    if (form.hasAttribute("data-unsaved-track")) return true;
    if (ignored(form) || form.getAttribute("role") === "search") return false;
    if (FILTER_WORDS.test(words(form))) return false;
    var buttons = buttonsIn(form);
    if (buttons.some(isSaveButton)) return true;
    if (buttons.some(function (b) { return REPORT_WORDS.test(buttonText(b)); })) return false;
    return true;
  }

  /** The form, or the nearest part of the section with a save button. */
  function scopeOf(field) {
    var main = field.closest("main");
    if (!main || ignored(field)) return null;
    var form = field.form || field.closest("form");
    if (form) return main.contains(form) && trackedForm(form) ? form : null;
    for (var node = field.parentElement; node && node !== main.parentElement; node = node.parentElement) {
      if (node.hasAttribute && node.hasAttribute("data-unsaved-track")) return node;
      if (buttonsIn(node).some(isSaveButton)) return node;
    }
    return null;
  }

  function isDataField(field) {
    if (!field || !field.matches || !field.matches(FIELDS)) return false;
    if (field.tagName === "INPUT" && NOT_DATA.test(field.type || "")) return false;
    if (field.readOnly || field.disabled) return false;
    if (FILTER_WORDS.test(words(field))) return false;
    var label = field.id && document.querySelector('label[for="' + cssEscape(field.id) + '"]');
    if (label && /search|filter/i.test(label.textContent || "")) return false;
    var box = field.closest("[role=search], .search, .filters, .filter-bar, .toolbar, .pagination");
    if (box) return false;
    return true;
  }
  function cssEscape(s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/"/g, '\\"');
  }

  // Changes made by code (filling a form for editing) are not the user's;
  // a widget such as Choices.js re-dispatches the user's pick, so an
  // untrusted event counts only right after the user acted on that spot.
  function byUser(e) {
    if (e.isTrusted) return true;
    if (!lastUser.node || Date.now() - lastUser.at > USER_EVENT_MS) return false;
    var t = e.target;
    var widget = lastUser.node.closest && lastUser.node.closest(".choices, .choices__inner, label, .relative");
    if (t === lastUser.node || t.contains(lastUser.node) || (widget && widget.contains(t))) return true;
    var owner = lastUser.owner;
    return !!owner && (owner === t || owner.contains(t) || t.contains(owner));
  }
  // script/choices.js moves an open list to <body> and redraws it after a
  // pick, so the option clicked is neither inside its dropdown nor still on
  // the page when the change arrives: note the dropdown when it is clicked.
  function dropdownOf(node) {
    var list = node && node.closest && node.closest(".custom-dropdown-list");
    return (list && list._customDropdown && list._customDropdown.element) || null;
  }

  function onEdit(e) {
    if (window.SessionLock && window.SessionLock.isLocked()) return;
    var field = e.target;
    if (!isDataField(field) || !byUser(e)) return;
    var scope = scopeOf(field);
    if (scope) dirty.add(scope);
  }
  function onUser(e) {
    lastUser = { node: e.target, owner: dropdownOf(e.target), at: Date.now() };
    // pressing save: the next successful write request saves this scope
    var b = e.target && e.target.closest && e.target.closest("button, input[type=submit], [role=button]");
    if (!b || e.type !== "click") return;
    var scopes = scopesFor(b);
    if (scopes.length && (b.type === "submit" || isSaveButton(b))) pending = { scopes: scopes, at: Date.now() };
    // Cancel / Close / Discard on an edit form or dialog throws the edits away
    if (DISCARD_WORDS.test(buttonText(b) + " " + (b.id || ""))) {
      scopes.forEach(function (s) { dirty.delete(s); });
    }
  }
  // The form a button belongs to; or, for buttons placed beside a form (Edit /
  // Save / Cancel under it), the changed forms in the nearest part of the
  // page that holds both.
  function scopesFor(b) {
    var form = b.form || b.closest("form");
    if (form) return [form];
    var main = b.closest("main");
    for (var node = b.parentElement; node && main && node !== main.parentElement; node = node.parentElement) {
      var found = [];
      dirty.forEach(function (s) { if (node.contains(s)) found.push(s); });
      if (found.length) return found;
    }
    return [];
  }
  function onSubmit(e) {
    pending = { scopes: [e.target], at: Date.now() };
  }
  function onReset(e) {
    dirty.delete(e.target);
  }

  // ── dirty state ───────────────────────────────────────────────────────────
  function inOverlay(el) {
    return !!el.closest("[role=dialog], .modal, [id*=Modal], [id*=modal], .fixed");
  }
  function live(scope) {
    if (!scope.isConnected) return false;
    var visible = !!(scope.offsetWidth || scope.offsetHeight || scope.getClientRects().length);
    return visible || !inOverlay(scope); // a closed dialog's edits were dropped
  }
  function isDirty() {
    var any = false;
    dirty.forEach(function (s) {
      if (live(s)) any = true;
      else if (!s.isConnected) dirty.delete(s);
    });
    return any;
  }
  function markClean(el) {
    if (!el) { dirty.clear(); pending = null; return; }
    dirty.forEach(function (s) { if (s === el || el.contains(s) || s.contains(el)) dirty.delete(s); });
  }

  // a successful write after pressing save clears that form
  var innerFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var method = String((init && init.method) || (input && input.method) || "GET").toUpperCase();
    var p = innerFetch(input, init);
    if (method !== "GET" && method !== "HEAD" && pending) {
      var claim = pending;
      p.then(function (res) {
        if (res && res.ok && Date.now() - claim.at < SAVE_WINDOW_MS) {
          claim.scopes.forEach(function (sc) { dirty.delete(sc); });
          if (pending === claim) pending = null;
        }
      }, function () {});
    }
    return p;
  };

  // ── the question ──────────────────────────────────────────────────────────
  var modal = null;
  function buildModal() {
    var root = document.createElement("div");
    root.id = "unsavedChangesModal";
    root.className = "fixed inset-0 hidden flex items-center justify-center";
    root.style.zIndex = "100000";
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-labelledby", "unsaved-title");
    root.setAttribute("data-unsaved-ignore", "");
    root.innerHTML =
      '<div class="absolute inset-0 bg-black bg-opacity-50"></div>' +
      '<div class="relative bg-white rounded-lg shadow-lg w-11/12 max-w-md p-6 z-10">' +
      '<div class="flex items-start mb-4"><div class="flex-shrink-0 mr-3">' +
      '<svg class="w-6 h-6 text-yellow-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"></path></svg>' +
      '</div><div class="flex-1"><h3 id="unsaved-title" class="text-lg font-semibold mb-2">Unsaved Changes</h3>' +
      '<p class="text-gray-700 unsaved-message"></p></div></div>' +
      '<div class="flex justify-end gap-3 mt-6">' +
      '<button type="button" class="unsaved-stay px-4 py-2 bg-gray-300 text-gray-700 rounded hover:bg-gray-400">Stay on this page</button>' +
      '<button type="button" class="unsaved-leave px-4 py-2 bg-red-600 text-white rounded hover:bg-red-700">Leave without saving</button>' +
      "</div></div>";
    document.body.appendChild(root);
    return root;
  }

  var asking = null;
  function confirmLeave(message) {
    if (leaving || !isDirty()) return Promise.resolve(true);
    if (window.SessionLock && window.SessionLock.isLocked()) return Promise.resolve(true);
    if (asking) return asking;
    if (!modal) modal = buildModal();
    modal.querySelector(".unsaved-message").textContent =
      message || "You have changes on this page that have not been saved. Leave without saving them?";
    modal.classList.remove("hidden");
    var stay = modal.querySelector(".unsaved-stay");
    var leave = modal.querySelector(".unsaved-leave");
    stay.focus();
    asking = new Promise(function (resolve) {
      function done(answer) {
        modal.classList.add("hidden");
        stay.removeEventListener("click", onStay);
        leave.removeEventListener("click", onLeave);
        document.removeEventListener("keydown", onKey, true);
        asking = null;
        if (answer) markClean();
        resolve(answer);
      }
      function onStay() { done(false); }
      function onLeave() { done(true); }
      function onKey(e) { if (e.key === "Escape") { e.preventDefault(); done(false); } }
      stay.addEventListener("click", onStay);
      leave.addEventListener("click", onLeave);
      document.addEventListener("keydown", onKey, true);
    });
    return asking;
  }

  // ── where leaving happens ─────────────────────────────────────────────────
  function guardNavigation(nav) {
    if (!nav || nav.__unsavedGuard || typeof nav.navigateToSection !== "function") return false;
    nav.__unsavedGuard = true;

    var showLoading = nav.showLoadingState;
    if (typeof showLoading === "function") {
      // the sidebar draws "Loading..." before it navigates: not over a dirty form
      nav.showLoadingState = function () {
        if (!bypassOnce && isDirty()) return;
        return showLoading.apply(this, arguments);
      };
    }

    var editWarning = nav.showEditWarningModal;
    if (typeof editWarning === "function") {
      // the personnel edit warning already asks: do not ask twice
      nav.showEditWarningModal = function (message, onConfirm) {
        return editWarning.call(this, message, function () {
          bypassOnce = true;
          markClean();
          try { return onConfirm.apply(this, arguments); } finally { bypassOnce = false; }
        });
      };
    }

    function wrap(name, restoreUrl) {
      var orig = nav[name];
      if (typeof orig !== "function") return;
      nav[name] = function () {
        var self = this;
        var args = arguments;
        var target = args[0];
        if (bypassOnce || !isDirty() || (target && typeof target === "string" && document.getElementById(target))) {
          return orig.apply(self, args);
        }
        var here = nav.currentSection;
        return confirmLeave().then(function (ok) {
          if (!ok) {
            if (restoreUrl && here) {
              window.history.pushState(
                { section: nav.getSectionNameFromId ? nav.getSectionNameFromId(here) : here, sectionId: here },
                "",
                "#" + here,
              );
            }
            return undefined;
          }
          if (name !== "returnToDashboard" && showLoading && args[1]) showLoading.call(self, args[1]);
          leaving = name === "returnToDashboard"; // it reloads the page
          return orig.apply(self, args);
        });
      };
    }
    wrap("navigateToSection", false);
    wrap("navigateToSectionWithoutHistory", true); // back/forward buttons
    wrap("returnToDashboard", false);
    return true;
  }

  function guardLogout() {
    var out = window.logout;
    if (typeof out !== "function" || out.__unsavedGuard) return !!(out && out.__unsavedGuard);
    var guarded = function () {
      var self = this;
      var args = arguments;
      if (window.SessionLock && (window.SessionLock.signingOut || window.SessionLock.isLocked())) {
        leaving = true;
        return out.apply(self, args);
      }
      return confirmLeave("You have changes that have not been saved. Sign out without saving them?").then(function (ok) {
        if (!ok) return undefined;
        leaving = true;
        return out.apply(self, args);
      });
    };
    guarded.__unsavedGuard = true;
    window.logout = guarded;
    return true;
  }

  window.addEventListener("beforeunload", function (e) {
    if (leaving || !isDirty()) return;
    if (window.SessionLock && (window.SessionLock.signingOut || window.SessionLock.isLocked())) return;
    e.preventDefault();
    e.returnValue = "";
    return "";
  });

  document.addEventListener("input", onEdit, true);
  document.addEventListener("change", onEdit, true);
  document.addEventListener("pointerdown", onUser, true);
  document.addEventListener("keydown", onUser, true);
  document.addEventListener("click", onUser, true);
  document.addEventListener("submit", onSubmit, true);
  document.addEventListener("reset", onReset, true);

  // window.navigation and window.logout are set by dashboard.js once the page
  // has loaded (and logout again by other scripts): keep them guarded.
  var tries = 0;
  var timer = setInterval(function () {
    guardNavigation(window.navigation);
    guardLogout();
    if (++tries > 600) clearInterval(timer); // a minute is plenty
  }, 100);
  window.addEventListener("load", function () {
    guardNavigation(window.navigation);
    guardLogout();
  });

  window.UnsavedChanges = {
    isDirty: isDirty,
    markClean: markClean,
    confirmLeave: confirmLeave,
  };
})();
