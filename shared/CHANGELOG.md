# Monkey Wrench — changelog

## 0.8.0

- **Export scripts…** saves plain `.user.js` files to this computer, for computers that can't
  sync. Pick all, some, or only the scripts changed since the last export. One script is saved as
  a file, several as a `.zip`. Stored values and settings are left out.
- Each script in the list has a **Save** button that saves it as a `.user.js` file.
- Importing a plain `.user.js` file over an installed script keeps its on/off state. Before, it
  switched the script on.

## 0.7.1

- `@match` and `@exclude-match` hosts that start with `*.` and have another `*`, such as
  `*://*.google.*/*`, work. Before, they never matched, so the script didn't run (or wasn't
  excluded) and nothing said why.

## 0.7.0

Fixes and features from the 2026-12-25 review. The numbers match that review and the
`v0.7.0 (…)` comments in the code.

### Your data
- **B1** "Make this browser match the cloud" stops when the cloud copy is missing or has no
  scripts. Before, it deleted every script here, and then in your other browsers.
- **B2** Values a script saves while a sync is running are kept.
- **B3** Values from a restored backup count as new, so the next sync doesn't undo them.
- **B4** The editor saves only what you changed in Values and Settings. The "changed elsewhere"
  warning no longer disappears when you flip the on/off switch.
- **B5** An edit made while an update downloads is kept, and a script deleted meanwhile stays
  deleted.
- **B23** Deleted scripts that are still open in a tab stop saving values. Leftovers from
  earlier versions are cleaned up once.

### Fixes
- **B6** The popup's main on/off switch works with the mouse.
- **B7** `@match http*://…` works.
- **B8** Removing the last `@exclude-match` takes effect at once.
- **B9** Adding a script at the end of the list, unblocking a site and starting the browser no
  longer unregister the other scripts. Where a rebuild is needed, the gap is shorter.
- **B10** WebDAV sync works with servers that send weak or altered ETags.
- **B11** `GM_openInTab` opens next to the tab after it was moved to another window.
- **B12** GitHub, GitLab, Gitea/Forgejo and Bitbucket file pages ending in `.user.js` open
  normally. Raw links still open the install page.
- **B13** Tabs that save the same value at the same time agree afterwards.
- **B14** An update whose download isn't newer than the installed version is not installed.
- **B15** Chromium: a plain `GM_xmlhttpRequest` no longer picks up another request's headers.
- **B16** `GM_saveTab` from two scripts at once keeps both.
- **B17** `GM_xmlhttpRequest` delivers responses over about 48 MB.
- **B18** `@include` and `@exclude` rules without a wildcard match addresses with a `#hash`.
- **B19** "Also run on" no longer limits a script that has no `@match` or `@include`.
- **B20** Half-typed fields in the Sync tab survive a refresh of the page.
- **B21** An update that drops an `@exclude` asks for review.
- **B22** Sync no longer re-registers scripts or uploads when only the key order differs.
- **B24** Cancelling "Save as" doesn't ask again; long notification timeouts work after the
  background goes idle; the Chromium helper page is closed when it's no longer needed.
- **B25** Help text is up to date, and backup file names use your local date.

### New
- **R1** Safety backups before an import, a bulk update or a one-sided sync, with an Undo button
  and a list under Settings.
- **R2** Version history for each script (editor, History tab), up to 20 versions.
- **R3** Chromium: `unsafeWindow` reaches the page's own variables, functions and methods on
  elements, also together with GM functions.
- **R4** Scripts with `@include` are loaded only on hosts their rules can match.
- **R5** `@require` files, resources and update checks download a few at a time.
- **R6** With "Enforce @connect" on, a window asks about hosts a script didn't list. The
  answers are in the script's Settings. `*.example.com` works in `@connect`.
- **R7** The popup lists scripts that run inside frames.
- **R8** Sites with scripts disabled sync between browsers, site by site.
- **R9** Imports from Tampermonkey and Violentmonkey keep the install link.
- **R10** A regression test suite (separate download).

Not changed: permissions, stored scripts and values, existing defaults, the backup format and
the sync file name.

## 0.6.0

### Security
- The install page refuses to work inside a frame, and its Install button is no longer
  focused and only becomes clickable after a second, so another site can't trick a click.
- Each sandboxed script runs in its own user-script world (where the browser supports
  `worldId`), and messages are checked against that world. One script can no longer wrap
  the messaging functions another uses and steal its token.
- Updates that ask for more access (new APIs, sites, `@connect` hosts, `@require` or
  `@resource` sources) are not installed automatically. A notification asks for review, and
  the dashboard lists the changes and asks before installing. The install page shows the same
  differences when you reinstall over an existing script.
- An update whose `@name`/`@namespace` doesn't match the installed script is refused.
- `@require` / `@resource` integrity hashes are checked: `#sha256=<hex>`, `#sha384-<base64>`,
  and so on, with several hashes allowed. MD5-only hashes can't be verified by the browser
  and are skipped with a console note.
- With "enforce @connect" on, `GM_notification` images and `GM_download` follow the
  `@connect` rules too.
- A warning appears when a WebDAV sync address uses plain http with a password.

### Fixes
- Scripts whose only grant is `unsafeWindow` (or that use `@sandbox raw`) now run in the
  page itself, so `unsafeWindow` is the real page window on Chromium too.
- `@run-at context-menu` scripts only run when picked from the right-click menu. Before,
  they ran on every page load.
- A `.meta.js` file without a trailing newline no longer replaces a script's code with just
  its header during an update.
- Typing in the popup's URL checker no longer triggers menu-command access keys.
- Aborting `GM_xmlhttpRequest` right after starting it now fires `onabort`/`onloadend`, and
  `GM.xmlHttpRequest`'s promise settles.
- Restoring a backup applies its settings before installing the scripts, then re-registers
  everything.
- Backups now carry cached `@require`/`@resource` files, so they restore offline. Older
  backups restore even when a library link is dead; the script is kept with a warning.
- Large `GM_download`s on Chromium (over 1 MB) go through a blob in the offscreen document
  instead of a data: URL that hit Chrome's URL size limit.
- Chromium: concurrent `GM_xmlhttpRequest`s to the same URL with different
  Referer/Cookie/User-Agent headers no longer pick up each other's headers.
- Pressing Save on unchanged code no longer marks an installed script as "edited", which
  had stopped its auto-updates.
- Picking "Make the cloud match this browser" during an automatic sync now runs after it
  finishes instead of returning the automatic sync's result.
- `@updateURL none` / `@downloadURL none` turn updates off, including in
  `GM_info.scriptWillUpdate`. `GM_info.isIncognito` is now filled in.
- Stored values are baked into registrations only for scripts that can read them, and are
  refreshed 2 s after writes stop rather than on every write. Resources are only included
  for scripts that use them.
- Chromium: background tabs no longer keep waking the service worker. They reconnect when
  they're shown again, and missed value changes are replayed.
- Unsupported grants (e.g. `GM_cookie`) are flagged on the install page and in the
  editor's Info tab. Scripts with no `@grant` also detect GM usage inside their
  `@require` libraries.
- The install page's "no @connect" warning matches the "enforce @connect" setting.

### New
- `window.onurlchange` and `window.addEventListener('urlchange', …)` for single-page sites.
- `GM_addStyle` / `GM_addElement`: content blocked by the page's Content Security Policy is
  re-injected the extension way. Styles work in both browsers; inline and src scripts need
  Chrome 135+ (`userScripts.execute`).
- Sync detects collisions: WebDAV uses ETags, Drive compares file versions and browser sync
  compares its header. It retries automatically when two browsers sync at once.
- Stored values sync key by key (newest change per key wins, including deletions).
- The editor checks syntax before saving (vendored acorn 8, MIT), marks the error and
  asks before saving broken code.
- The editor warns before overwriting a version changed elsewhere (update, sync or
  another tab), and reloads quietly when you have no unsaved edits.
- `@top-level-await`.
- `GM_getResourceURL(name, isBlobUrl)`: blob: URLs by default on Chromium (data: URLs on
  Firefox unless asked).
- `@sandbox raw|JavaScript|DOM`.
- `GM_download`: `onprogress`, `timeout`/`ontimeout`, `onabort` and a working `abort()`.
- Dashboard: **Install file…** reviews a local `.user.js` on the install page before
  installing.

New permissions: `scripting` (context-menu trigger and CSP fallback) and `contextMenus`.
