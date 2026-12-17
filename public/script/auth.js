(function () {
  class AuthService {
    constructor() {
      this.API_BASE = "/api/users"; // Relative path (same server)
      this.ACCESS_TOKEN_KEY = "token";
      this.REFRESH_TOKEN_KEY = "refresh_token";
      this.USER_KEY = "user_data";

      // Idle time no longer signs the user out: the dashboard locks
      // instead (script/session-lock.js) and keeps the work on the page.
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
