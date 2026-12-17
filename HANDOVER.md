# Handover: lock screen, unsaved-changes warning, create-user error

Branch: `cleanup/lock-screen-unsaved-warning`, in NAVY-PAYROLL, DIA-PAYROLL and
DSA-PAYROLL. This text is the same in all three repositories. A second pass
fixed bug E and checked the warning page by page (see "Second pass" below).
Nothing has been merged or deployed and no pull request is open.

## The task

**C. Lock screen instead of the inactivity logout.** Modelled on the cirerms
repository (`public/js/shell/lock.js`, the lock/unlock routes in
`src/modules/auth`, `allowLocked` in `src/middleware/auth.js`, and the 423
handling in `public/js/core/api.js`). The goals:

- Lock after 5 minutes idle (kept as a single setting) or from a "Lock Screen" entry.
- While locked, the page is hidden and inert but stays loaded, so background
  work (reports, calculations, polling, async exports) carries on.
- While locked, the server refuses that token's requests with 423. The
  exceptions are unlock, logout, and status/download reads of jobs that are
  already running.
- Unlock needs the user's own password, checked on the server and rate limited.
  Sign Out is also on the lock screen.
- After unlocking, the user is exactly where they were. All open tabs lock and
  unlock together.
- If the token has expired, unlocking renews it instead of signing the user out.

**D. Unsaved-changes warning on create/edit forms.** One shared script, loaded
by the dashboard shell. It warns before:

- section navigation, the back button and the Dashboard link;
- browser close or refresh;
- logout;
- class switch (which happens through navigation or a reload).

It must not fire on search, filter or report forms, and must not interfere with
the lock screen. It uses opt-out attributes, so the section files do not each
need editing.

**E. Create-user error shown before the success message.** In
`public/sections/create-user.html` (submit handler) and POST `/api/users`, find
the real cause, fix it, and make the catch block report the actual error.

## What is done (by file)

Server side, all three apps:

- `lib/sessionLock.js` (new, identical in all three). Holds lock state in
  memory, keyed by a SHA-256 of the login token. It provides:
  - `SESSION_IDLE_MINUTES` (default 5), the one idle setting;
  - the rule for which requests may pass while locked: GET/HEAD to paths with a
    segment such as `status`, `progress`, `job(s)`, `download`, `result`,
    `*-status` or `status-*`;
  - the unlock throttle: 5 wrong passwords per user, then 15 minutes' wait;
  - a 24-hour window in which an expired token can still be renewed by
    unlocking.
- `middware/authentication.js`:
  - `verifyToken` now returns 423 `{code: "SESSION_LOCKED", reason}` for a
    locked token, except for requests that may pass and the async-export
    loopback replay.
  - `verifyToken.allowLocked` skips the check.
  - Sets `req.auth_token` and `req.token_payload`.
- `middware/asyncExport.js`: adds `isInternalReplay(req)`, so an export
  accepted before the lock can finish.
- `routes/auth/sessionLock.js` (new), mounted at `/api/session` in
  `routes/index.js`:
  - `GET /status` returns `{locked, reason, idleMinutes}`.
  - `POST /lock` takes `{reason}`.
  - `POST /unlock` takes `{password}` and returns `{unlocked, token?}`. It
    accepts an expired token for 24 hours and then returns a renewed 8-hour
    token with the same payload.
  - Password check in NAVY: `hr_employees.password` (hashed formats only), and
    the token must still equal `users.token` for normal class logins.
  - Password check in DIA/DSA: the bank account number (as at sign in),
    `hr_employees.password` (any stored format, including plaintext), or the
    plaintext payroll password in `users`. DIA/DSA
    do not store or check tokens in the database.
- NAVY only: `routes/administration/users.js`. POST `/api/users/logout` uses
  `verifyToken.allowLocked` and clears the lock.

Browser side, all three apps:

- `public/script/session-lock.js` (new, identical in all three). Loaded in the
  `<head>` of `public/dashboard.html`. It does the following:
  - Builds the lock screen in the app's theme colour, read from `.text-navy`.
  - Adds a lock icon in the header (after Profile) and a "Lock Screen" item
    above Logout in the sidebar.
  - Runs the idle timer, shared across tabs.
  - Syncs tabs through the `payroll-session-lock` localStorage key.
  - Wraps `fetch`:
    - While locked, new API requests wait for the unlock.
    - A 423 response, or a 401 "Token has expired", locks the screen; the
      request is retried after the unlock.
    - A token replaced on unlock is swapped for the new one in later requests,
      including sections that cached the old token.
  - After a reload, the page comes back still locked.
  - Sign Out calls the dashboard's `logout()`.
- `public/script/unsaved-changes.js` (new, identical in all three). Loaded in
  the `<head>` of `public/dashboard.html`. It does the following:
  - Tracks user edits inside `<main>`.
  - Shows a modal in the same style as the section AlertModal.
  - Wraps `window.navigation`: `navigateToSection`,
    `navigateToSectionWithoutHistory` (used by back/forward), `returnToDashboard`
    and `showLoadingState`. It also wraps `window.logout`, and adds a
    `beforeunload` handler.
  - Clears the dirty flag on form reset, or when a write request succeeds after
    the user pressed the form's save or submit button.
  - Opt-out: `data-unsaved-ignore`. Forced tracking: `data-unsaved-track`.
  - Is silent while the screen is locked or the user is signing out from it.
- `public/dashboard.html`: two `<script>` tags. No other markup changed.
- `public/script/auth.js`: removes the inactivity logout, its warning dialog,
  the "return to class after timeout" logic and the request counting that only
  served it.
- `public/script/dashboard.js`: removes the second 5-minute logout timer and
  keeps `window.logout`.

## Second pass

### Bug E: the cause and the fix

- Cause in DIA and DSA: after a successful POST `/api/users`, the submit
  handler refreshed the user list through `window.personnelManager`. That
  object is left behind by an earlier section (Control Users, Current
  Personnel or Enquiry), and its method was called on its own, without its
  object, so it threw "Cannot set properties of undefined (setting
  'personnel')". The outer catch then showed "User Creation Failed" with the
  success text while the success popup still read "Processing...". The user
  had in fact been created.
- NAVY already called the method with `.call(mgr)` inside its own try/catch,
  so it did not show the error, but it kept the same fragile refresh.
- The `choices.js` dropdowns were not part of the cause: each one keeps a
  hidden input with the field's name, so role and payroll class reach
  `new FormData(this)`. The error was not a second POST answered with 409:
  it was the exception above.
- Fix, `public/sections/create-user.html`, all three apps:
  - the list refresh is removed, with a comment saying why. The success popup
    opens Control Users after 4 seconds, and that section loads a fresh list.
  - the catch shows `result.error`, then `err.message`, then a plain fallback,
    and logs the error to the console.
  - a reply that is not JSON shows the HTTP status instead of a parse error.
- DIA and DSA only, `routes/administration/users.js`: a duplicate user ID or
  email now returns 409 with "User ID ... already exists." or "Email ... is
  already registered." instead of 500 "Database error". NAVY already did this.

### Unsaved-changes warning

- `public/script/unsaved-changes.js`, all three (still identical): a pick from
  a `choices.js` dropdown now marks the form changed. `choices.js` moves the
  open list to `<body>` and redraws it after a pick, so the option clicked was
  neither inside the dropdown nor on the page when the change event arrived.
  The script now notes which dropdown owns the list at the moment of the click
  (`list._customDropdown.element`).
- Every section was opened and typed into in all three apps. These were
  tracked although they only filter, run reports or test something, and now
  carry `data-unsaved-ignore`:
  - `analysis-of-normal-hours.html`: the `normalHoursForm` form;
  - `salary-variance-analysis.html`: the root section;
  - `debug.html`: the root div;
  - `changes-personnel-data.html`: the root div (search and filter only);
  - `role-permissions.html`: the role picker card;
  - DIA and DSA only, `input-variable-report.html`: the "group by pay type"
    checkbox.
- Left tracked on purpose:
  - create and edit forms, and the upload pages;
  - `current-personnel.html`: a picked batch file;
  - DSA `monthly-allowance-upload.html`: its upload options;
  - DIA `running-cost-register.html`: it is a data-entry form;
  - Settings fields are read-only until Edit is pressed, so they only count
    after that.
- `public/dashboard.html` was not changed in this pass.

## What is NOT done

1. **No real browser was used in the second pass.** A browser could not be
   installed on the machine used, so the dashboard was driven in jsdom (see
   "How it was checked"). Layout, focus and real cross-tab storage events were
   not seen. NAVY was checked in Chromium in the first pass.
2. **The idle timer was not re-run** in the second pass. Its code is unchanged
   since the first pass, where it fired at the set time in NAVY.
3. **Nothing has been run against a real database or the real `server.js`.**
   The tests used a local, empty test database.
4. **The in-memory versus Redis question is still open** (see Known risks).

## Known risks

- Lock state is held in memory, in one process. A restart forgets the
  server-side lock; the browser stays locked and still asks for the password.
  If the app ever runs as several processes, the state must move to Redis or
  the database.
- DIA/DSA unlock accepts the same credential as their sign in: the
  password or the bank account number (spaces and dashes ignored, at least
  6 digits), so users who sign in with their account number can unlock.
  The lock screen label reads "Password or account number" there
  (sent by GET /api/session/status as credentialLabel); Navy keeps "Password".
- Sign Out on the lock screen runs the dashboard's normal Logout: a user who
  came in through the personal login returns to user-dashboard.html (class
  picker, still signed in there); a direct admin login returns to
  personnel-login.html.
- DIA/DSA dashboards call POST `/api/users/logout`, which does not exist in
  those apps (404). This was already the case before this branch. A lock entry
  for a signed-out token stays until it expires; this is harmless, because the
  token is discarded.
- The allowed-while-locked rule is path based. A GET route whose path contains
  `status`, `progress`, `job`, `download` or `result` stays readable while
  locked. Review the route list if that matters.
- Requests with a streamed body cannot be retried after a 423. Normal JSON and
  FormData bodies can.
- `unsaved-changes.js` and `session-lock.js` both wrap `window.fetch`, as do
  `async-export.js` and the old `auth.js`. The load order in `dashboard.html`
  matters: `async-export.js`, then `session-lock.js`, then
  `unsaved-changes.js`.

## How it was checked

### Second pass, all three apps

A local MariaDB test database per app (`navy_test`, `dia_test`, `dsa_test`)
with a few users, roles and personnel rows; never a real or live database. A
throwaway harness outside the repository mounted the real `/api/session` and
`/api/users` routes and the real `verifyToken`, and served `public/`. The
dashboard ran in jsdom with the real `dashboard.html` scripts.

- curl, all three, all as expected:
  - create user returns 201 and writes the row; a duplicate ID or email
    returns 409; a missing payroll class returns 400;
  - lock, then GET and POST return 423; job status returns 200 while locked;
  - 5 wrong passwords return 422, then 429;
  - unlock with an argon2 password; in DIA and DSA also with the account
    number typed with dashes;
  - an expired token reports `locked: expired`, and unlocking renews it.
- Create user, after opening Control Users first: before the fix DIA and DSA
  showed "User Creation Failed" at submit; after it, none of the three shows
  an error, the popup shows success and Control Users opens.
- Dashboard checks, 31 per app, all passed:
  - lock icon and sidebar item; the unlock label is "Password" in NAVY and
    "Password or account number" in DIA and DSA;
  - a dropdown pick or typing marks the form changed, a change made by code
    alone does not;
  - leaving, the back button and logout ask first; Stay keeps the form;
    refresh gives the browser prompt; Reset clears; a clean form leaves
    without asking; the Pay Slips report never warns;
  - saving a new user clears the warning;
  - a request made while locked waits and completes after unlocking; a wrong
    password shows an error; the half-filled form is kept; the warning stays
    silent while locked; Sign Out from the lock screen does not ask;
  - a second tab locks and unlocks with the first (simulated storage event);
  - an expired token locks the screen and unlocking renews it.

### First pass, NAVY only

All checks were against NAVY, using a throwaway harness outside the repository:
an Express app that mounts the real `routes/auth/sessionLock.js` and the real
`verifyToken` with a fake `config/db`, serves `public/`, and returns empty data
for other routes. Chromium was driven by Playwright.

- curl, all as expected:
  - lock, then a protected GET returns 423;
  - `/api/slow-job/status` returns 200 while locked;
  - a POST returns 423 while locked;
  - 5 wrong passwords return 422, then the next returns 429;
  - an expired token gives status `locked: expired`; unlocking returns a new
    token, which works.
- Browser, all as expected:
  - A half-filled create-user form survives lock and unlock, in the same
    section.
  - A second tab locks and unlocks with the first.
  - A request made while locked waits and then completes.
  - A job-status poll keeps running while locked.
  - A wrong password shows an error.
  - The idle lock fires at the configured time.
  - A reload while locked stays locked.
  - Sign Out from the lock screen leaves without any unsaved or `beforeunload`
    prompt.
  - With an expired token, the API call locks the screen; unlocking renews the
    token and the call completes; a request using the old cached token also
    succeeds.
  - Unsaved warning appears on navigation, the back button and logout; Stay
    keeps the form; refresh gives the browser prompt; Reset clears the warning.
- `node --check` on every changed JS file in all three repositories.

## Next steps

1. Run the three apps in a real browser against a staging copy of the
   database and repeat the dashboard checks above, including two real tabs.
2. On staging, check:
   - unlock with real argon2/md5/PBKDF2 hashes;
   - in NAVY, the `users.token` check and renewal for normal and class-switched
     logins;
   - an async export and a payroll calculation started before locking.
3. Decide the open question: in-memory versus Redis lock state.
4. DIA and DSA keep the payroll password in `users` as plain text, as before
   this branch. Not changed here; worth a separate task.
5. Open one pull request per repository against its default branch (NAVY and
   DIA: `master`; DSA: `main`). Merging `master` deploys NAVY and DIA to the live
   server.
