(function () {
  class AuthService {
    constructor() {
      this.API_BASE = "/api/users"; // Relative path (same server)
      this.ACCESS_TOKEN_KEY = "token";
      this.REFRESH_TOKEN_KEY = "refresh_token";
      this.USER_KEY = "user_data";

      this.inactivityTimer = null;
      this.warningTimer = null;

      // 5 minutes inactivity timeout
      this.INACTIVITY_TIMEOUT = 5 * 60 * 1000; // 5 minutes
      this.WARNING_TIME = 1 * 60 * 1000; // Warn 1 minute before

      // Activity events
      this.activityEvents = [
        "mousedown",
        "mousemove",
        "keypress",
        "scroll",
        "touchstart",
        "click",
      ];

      // Work in progress keeps the session open (see isBusy)
      this.pendingRequests = 0;
      this.lastRequestEnd = 0;
      this.RECENT_REQUEST_MS = 6000; // job pages poll every 1-2 s
      this.LONG_WAIT_MS = 30000; // background checks are shorter than this
      this.RESUME_KEY = "resume_class";
      this.trackRequests();

      // Auto-initialize if logged in AND on dashboard
      if (this.isLoggedIn() && this.isDashboard()) {
        this.startInactivityTracking();
        this.resumeClassAfterTimeout();
      }
    }

    // ============================================
    // WORK IN PROGRESS
    // ============================================
    // A long job (payroll calculation, save/recall, reports, backups,
    // uploads) is a request still running, or one a page keeps polling.
    // The inactivity logout waits for it instead of cutting it off.

    trackRequests() {
      if (window.__authFetchTracked) return;
      window.__authFetchTracked = true;
      const self = this;
      const nativeFetch = window.fetch.bind(window);
      window.fetch = function () {
        self.pendingRequests++;
        const done = () => {
          self.pendingRequests = Math.max(0, self.pendingRequests - 1);
          self.lastRequestEnd = Date.now();
        };
        try {
          const p = nativeFetch.apply(window, arguments);
          p.then(done, done);
          return p;
        } catch (e) {
          done();
          throw e;
        }
      };
    }

    isBusy() {
      return this.pendingRequests > 0 || Date.now() - this.lastRequestEnd < this.RECENT_REQUEST_MS;
    }

    // ============================================
    // RETURN TO THE CLASS IN USE AFTER A TIMEOUT
    // ============================================
    // Logging in always opens the user's own class. If the inactivity logout
    // happened while they had switched to another class, switch back to it
    // once they log in again.

    tokenPayload(token) {
      try {
        const part = String(token || "").split(".")[1];
        return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
      } catch {
        return null;
      }
    }

    rememberClassForResume() {
      const t = this.tokenPayload(this.getAccessToken());
      if (!t || !t.user_id || !t.current_class || t.current_class === t.primary_class) {
        localStorage.removeItem(this.RESUME_KEY);
        return;
      }
      localStorage.setItem(this.RESUME_KEY, JSON.stringify({ user: String(t.user_id), cls: t.current_class, at: Date.now() }));
    }

    async resumeClassAfterTimeout() {
      let saved = null;
      try {
        saved = JSON.parse(localStorage.getItem(this.RESUME_KEY) || "null");
      } catch {}
      if (!saved) return;
      localStorage.removeItem(this.RESUME_KEY); // once only
      const t = this.tokenPayload(this.getAccessToken());
      if (!t || String(t.user_id) !== saved.user || t.current_class === saved.cls) return;
      if (Date.now() - Number(saved.at || 0) > 12 * 60 * 60 * 1000) return;

      const note = document.createElement("div");
      note.id = "resumeClassNotice";
      note.style.cssText =
        "position:fixed;inset:0;z-index:10001;background:rgba(255,255,255,.85);display:flex;" +
        "align-items:center;justify-content:center;font:600 16px sans-serif;color:#166534;";
      note.textContent = "Returning you to the payroll class you were working in...";
      (document.body || document.documentElement).appendChild(note);
      try {
        const res = await fetch("/switch-class", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.getAccessToken()}` },
          body: JSON.stringify({ targetClass: saved.cls }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.token) throw new Error(data.error || "switch failed");
        localStorage.setItem(this.ACCESS_TOKEN_KEY, data.token);
        if (data.newClass && data.newClass.id) localStorage.setItem("current_class", data.newClass.id);
        window.location.reload();
      } catch (err) {
        console.warn("Could not return to the previous class:", err.message);
        note.remove();
      }
    }

    // ============================================
    // INACTIVITY TRACKING
    // ============================================

    startInactivityTracking() {
      console.log("⏱️ Inactivity tracking started (5 minutes)");

      // Listen for user activity
      this.activityEvents.forEach((event) => {
        document.addEventListener(event, () => this.resetTimer(), true);
      });

      // Stop tracking when leaving dashboard.html
      window.addEventListener("pagehide", () => {
        this.stopTracking();
        console.log("⏹️ Inactivity tracking stopped (left dashboard)");
      });

      // Start timer
      this.resetTimer();
    }

    isDashboard() {
      return window.location.pathname.endsWith("dashboard.html");
    }

    resetTimer() {
      this.busySince = null;
      // Clear existing timers
      if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
      if (this.warningTimer) clearTimeout(this.warningTimer);

      // Close warning if open
      this.closeWarning();

      // Set warning at 4 minutes (not while work is in progress)
      this.warningTimer = setTimeout(() => {
        if (!this.isBusy()) this.showWarning();
      }, this.INACTIVITY_TIMEOUT - this.WARNING_TIME);

      // Set timeout at 5 minutes
      this.inactivityTimer = setTimeout(() => {
        this.handleTimeout();
      }, this.INACTIVITY_TIMEOUT);
    }

    showWarning() {
      if (document.getElementById("inactivity-warning")) return;

      const warning = document.createElement("div");
      warning.id = "inactivity-warning";
      warning.innerHTML = `
      <div style="
        position: fixed;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background: rgba(0,0,0,0.7);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 10000;
      ">
        <div style="
          background: white;
          padding: 30px;
          border-radius: 10px;
          max-width: 400px;
          text-align: center;
        ">
          <h2 style="color: #f59e0b; margin: 0 0 15px;">⚠️ Inactivity Warning</h2>
          <p style="color: #666; margin: 0 0 20px;">
            You will be logged out in <strong id="countdown-seconds">60</strong> seconds.
          </p>
          <button id="stay-btn" style="
            background: #3b82f6;
            color: white;
            border: none;
            padding: 12px 24px;
            border-radius: 6px;
            cursor: pointer;
            font-size: 16px;
          ">Stay Logged In</button>
        </div>
      </div>
    `;

      document.body.appendChild(warning);

      // Stay button handler
      document.getElementById("stay-btn").addEventListener("click", () => {
        this.resetTimer();
      });

      // Countdown
      let seconds = 60;
      const interval = setInterval(() => {
        seconds--;
        const el = document.getElementById("countdown-seconds");
        if (el) el.textContent = seconds;
        if (seconds <= 0) clearInterval(interval);
      }, 1000);

      warning.dataset.interval = interval;
    }

    closeWarning() {
      const warning = document.getElementById("inactivity-warning");
      if (warning) {
        if (warning.dataset.interval) {
          clearInterval(parseInt(warning.dataset.interval));
        }
        warning.remove();
      }
    }

    async handleTimeout() {
      // A job is still running: wait for it. After a long job the user gets
      // a fresh 5 minutes to see the result; after a short background check
      // the logout goes ahead.
      if (this.isBusy()) {
        if (!this.busySince) this.busySince = Date.now();
        console.log("⏱️ Inactivity time reached, but work is in progress - waiting");
        this.inactivityTimer = setTimeout(() => this.handleTimeout(), 2000);
        return;
      }
      const waited = this.busySince ? Date.now() - this.busySince : 0;
      this.busySince = null;
      if (waited > this.LONG_WAIT_MS) {
        this.resetTimer();
        return;
      }

      console.log("⏱️ 5 minutes of inactivity - logging out");

      this.closeWarning();
      this.rememberClassForResume();
      this._timeoutLogout = true;

      // Try to logout via API
      await this.logout();
    }

    stopTracking() {
      this.busySince = null;
      if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
      if (this.warningTimer) clearTimeout(this.warningTimer);
      this.closeWarning();
    }

    // ============================================
    // LOGIN
    // ============================================

    async login(user_id, password, payroll_class) {
      try {
        const response = await fetch(`${this.API_BASE}/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ user_id, password, payroll_class }),
        });

        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || "Login failed");
        }

        // Store tokens
        localStorage.setItem(this.ACCESS_TOKEN_KEY, data.token);
        localStorage.setItem(this.REFRESH_TOKEN_KEY, data.refresh_token);

        // Start inactivity tracking (dashboard only)
        if (this.isDashboard()) {
          this.startInactivityTracking();
        }

        console.log("✅ Login successful");
        return data;
      } catch (error) {
        console.error("❌ Login failed:", error.message);
        throw error;
      }
    }

    // ============================================
    // LOGOUT
    // ============================================

    async logout() {
      try {
        const token = localStorage.getItem("token");
        if (token) {
          await fetch("/api/users/logout", {
            method: "POST",
            headers: {
              Authorization: "Bearer " + token,
              "Content-Type": "application/json",
            },
          });
        }
      } catch (err) {
        console.error("Logout error:", err);
      } finally {
        var pid = sessionStorage.getItem("_pid");
        // var ppwd = sessionStorage.getItem("_ppwd");
        var preLoginToken = localStorage.getItem("pre_login_token"); // ← restore this
        var userId = localStorage.getItem("user_id");
        var fullName = localStorage.getItem("full_name");
        var role = localStorage.getItem("role");
        var cls = localStorage.getItem("class");
        var capabilities = localStorage.getItem("capabilities");
        var resume = this._timeoutLogout ? localStorage.getItem(this.RESUME_KEY) : null;

        localStorage.clear();
        sessionStorage.clear();

        if (pid) sessionStorage.setItem("_pid", pid);
        // if (ppwd) sessionStorage.setItem("_ppwd", ppwd);
        if (preLoginToken) localStorage.setItem("token", preLoginToken); // clean, no current_class
        if (preLoginToken)
          localStorage.setItem("pre_login_token", preLoginToken);
        if (userId) localStorage.setItem("user_id", userId);
        if (fullName) localStorage.setItem("full_name", fullName);
        if (role) localStorage.setItem("role", role);
        if (cls) localStorage.setItem("class", cls);
        if (capabilities) localStorage.setItem("capabilities", capabilities);
        if (resume) localStorage.setItem(this.RESUME_KEY, resume);
        this._timeoutLogout = false;

        this.stopTracking();
        // Staff-portal users go back to user-dashboard.html (class picker re-opens);
        // direct admin logins have no pre-login token and go back to their login page.
        if (preLoginToken) {
          sessionStorage.setItem("_from_logout", "true");
          window.location.href = "user-dashboard.html";
        } else {
          window.location.href = "personnel-login.html";
        }
      }
    }

    // ============================================
    // MAINTENANCE NOTICE (a backup is being restored)
    // ============================================

    async showMaintenanceNotice(response) {
      try {
        const data = await response.json();
        if (!data || !data.maintenance) return;
        let el = document.getElementById("maintenanceNotice");
        if (!el) {
          el = document.createElement("div");
          el.id = "maintenanceNotice";
          el.setAttribute("role", "status");
          el.style.cssText =
            "position:fixed;top:0;left:0;right:0;z-index:10000;background:#b45309;color:#fff;" +
            "padding:10px 16px;text-align:center;font-weight:600;font-size:14px;";
          document.body.appendChild(el);
        }
        el.textContent = data.message || data.error;
        clearTimeout(this._maintenanceTimer);
        this._maintenanceTimer = setTimeout(() => el.remove(), 15000);
      } catch {
        /* not JSON: ignore */
      }
    }

    // ============================================
    // AUTHENTICATED REQUESTS
    // ============================================

    async fetchWithAuth(url, options = {}) {
      console.log("🔐 Making authenticated request to", url);
      let accessToken = this.getAccessToken();

      if (!accessToken) {
        window.location.href = "personnel-login.html";
        throw new Error("No access token");
      }

      options.headers = {
        ...options.headers,
        Authorization: `Bearer ${accessToken}`,
      };

      let response = await fetch(url, options);

      console.log(response.status, response.statusText, "rseponse", url);

      // A restore is running: say so instead of failing silently.
      if (response.status === 503) this.showMaintenanceNotice(response.clone());

      //   If token expired, try refresh
      if (response.status === 401) {
        try {
          await this.refreshToken(); // try refresh first
          options.headers.Authorization = `Bearer ${this.getAccessToken()}`;
          response = await fetch(url, options); // retry once
          if (response.status === 401) await this.logout(); // still 401 → logout
        } catch {
          await this.logout();
        }
      }

      return response;
    }

    // ============================================
    // REFRESH TOKEN
    // ============================================

    async refreshToken() {
      try {
        const refreshToken = this.getRefreshToken();

        if (!refreshToken) {
          throw new Error("No refresh token");
        }

        const response = await fetch(`${this.API_BASE}/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: refreshToken }),
        });

        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || "Refresh failed");
        }

        // Update access token
        localStorage.setItem(this.ACCESS_TOKEN_KEY, data.token);

        console.log("🔄 Token refreshed");
        return data.token;
      } catch (error) {
        console.error("❌ Refresh failed:", error);
        throw error;
      }
    }

    // ============================================
    // HELPERS
    // ============================================

    getAccessToken() {
      return localStorage.getItem(this.ACCESS_TOKEN_KEY);
    }

    getRefreshToken() {
      return localStorage.getItem(this.REFRESH_TOKEN_KEY);
    }

    clearAuth() {
      localStorage.removeItem(this.ACCESS_TOKEN_KEY);
      localStorage.removeItem(this.REFRESH_TOKEN_KEY);
      localStorage.removeItem(this.USER_KEY);
    }

    isLoggedIn() {
      return !!this.getAccessToken();
    }
  }

  window.AuthService = AuthService;
  window.authService = new AuthService();
})();
