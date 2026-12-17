# Handover: lock screen, unsaved-changes warning, create-user error

Branch: `cleanup/lock-screen-unsaved-warning`, in NAVY-PAYROLL, DIA-PAYROLL and
DSA-PAYROLL. This text is the same in all three repositories. Work stopped part
way through; nothing has been merged or deployed and no pull request is open.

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

## What is NOT done

1. **Bug E (create-user) is not fixed in any app.**
   - NAVY already has part of an earlier fix: the list refresh is wrapped in its
     own try/catch. The outer catch still shows `result.error`, which is empty
     when the exception comes from the code, not from the server. It should
     show `err.message`.
   - While testing I found that `public/script/choices.js` replaces the
     `<select>` elements for role and payroll class with
     `<div class="custom-dropdown-wrapper" name="..." data-dropdown-converted>`.
     Check how their values reach `new FormData(this)`. A hidden input or a
     missing `payroll_class` may be part of the real cause.
   - The other suspect is the section script running twice, which would attach
     two submit listeners. The second POST then gets 409 ("already exists"),
     which would show its error while the first shows "Processing...". Check the
     Network tab for two POST `/api/users` requests.
   - Do the same in DIA and DSA. Their `create-user.html` sends a password and
     differs from NAVY.
2. **Unsaved-changes heuristics are not validated across the 87 sections.**
   - Report and filter forms are told apart by id/name/class words and by
     button text (`trackedForm` and `scopeOf`).
   - Sections without a `<form>` are tracked only around a save-like button.
   - Run every section and adjust: add `data-unsaved-ignore` or
     `data-unsaved-track` where needed, or tune the word lists.
3. **The custom dropdown in `script/choices.js` may not mark a form dirty.**
   Its change events are dispatched by code (untrusted). `byUser()` accepts
   these only if the user clicked inside `.choices`, `label` or `.relative`
   within the last 1.5 s. Check this against the `custom-dropdown-wrapper`
   markup.
4. **"Clear on successful save" is not proven end to end.** The create-user
   test could not submit because of the custom dropdowns (point 1).
5. **DIA and DSA were not run in a browser.** Only the NAVY front end was
   exercised. DIA/DSA server modules passed `node --check` only. Their
   `dashboard.html` markup matches the selectors used (`header
   button[aria-label="Settings"]` and `#sidebar button.logout`).
6. **Nothing has been run against a real database or the real `server.js`.**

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

1. Fix bug E as described above, in all three apps.
2. Run every section in a browser:
   - Confirm report and filter forms never warn and create/edit forms do.
   - Add `data-unsaved-ignore` or `data-unsaved-track` where the heuristics are
     wrong.
   - Check the `choices.js` custom dropdown.
3. Test DIA and DSA the same way as NAVY: lock/unlock, two tabs, expired token,
   Sign Out, the unsaved warning.
4. Test against a real database on staging:
   - unlock with real argon2/md5/PBKDF2 hashes;
   - in NAVY, the `users.token` check and renewal for normal and class-switched
     logins;
   - an async export and a payroll calculation started before locking.
5. Decide the open question: in-memory versus Redis lock state.
6. Open one pull request per repository against its default branch (NAVY and
   DIA: `master`; DSA: `main`). Merging `master` deploys NAVY and DIA to the live
   server.
