# How to use Monkey Wrench

> Monkey Wrench is shared as is, with [no warranty or support](README.md#no-warranty-or-support).

New to userscripts? Start at the top. Otherwise, jump to what you need:

- [What is this?](#what-is-this)
- [Set it up](#set-it-up)
- [Install a script](#install-a-script)
- [Turn scripts on and off](#turn-scripts-on-and-off)
- [Write your own script](#write-your-own-script)
- [Update scripts](#update-scripts)
- [Back up and undo](#back-up-and-undo)
- [Move from Tampermonkey or Violentmonkey](#move-from-tampermonkey-or-violentmonkey)
- [Use it on more than one computer](#use-it-on-more-than-one-computer)
- [Stay safe](#stay-safe)
- [Fix common problems](#fix-common-problems)

## What is this?

A userscript is a small piece of JavaScript that changes how a website looks or works: hiding
clutter, adding buttons, filling in a missing feature. Monkey Wrench is the browser extension
that stores your scripts and runs each one on the right pages.

## Set it up

1. Install the package for your browser. The [README](README.md#install) has the steps for
   Chromium, Firefox and Ladybird.
2. Click the Monkey Wrench icon in the toolbar, then **Dashboard**.
3. If you see **Finish setting up Monkey Wrench**, follow the buttons there. Scripts can't run
   until that message is gone:
   - **Chromium (Chrome, Brave and so on):** click **Open extension settings**, turn on
     **Allow User Scripts** (version 138 and newer) or **Developer mode** (older versions), then
     come back and click **Check again**.
   - **Firefox:** click **Allow access to websites**, then **Allow user scripts**.

## Install a script

**From a website.** Click a link that ends in `.user.js`, for example on
[Greasy Fork](https://greasyfork.org). Monkey Wrench opens a page that shows where the script
runs and what it's allowed to do. If that looks right, click **Install**.

**From a link you copied.** Dashboard > **Install from URL**.

**From a file.** Dashboard > **Install file…**, or drop the file on the dashboard. Use
**Install file…** for a script you don't know yet, because it shows you the details first.

Then reload the website. Scripts start working when the page loads.

## Turn scripts on and off

Click the toolbar icon while you're on a website. From there you can:

- turn a single script on or off
- stop one script from running on this site only
- turn off **Scripts allowed on this site** to stop all of them here
- turn off **Run userscripts** to stop everything, everywhere
- use any **Commands** that the scripts on this page add

Reload the page to see the change.

## Write your own script

1. Go to the site you want to change, click the toolbar icon, then **+ New for this site**.
2. Put your code in the middle of the template.
3. Press **Ctrl+S** to save, then reload the site.

Here's a complete script to try. It turns the background of example.com light blue:

```js
// ==UserScript==
// @name         Blue example
// @namespace    monkeywrench
// @version      0.1.0
// @description  Turns example.com light blue
// @match        https://example.com/*
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  document.body.style.background = 'lightblue';
})();
```

The lines at the top tell Monkey Wrench what to do with the script:

| Line | What it does |
| --- | --- |
| `@name` | The name in your list |
| `@version` | Raise it when you change the script, so updates are noticed |
| `@match` | Which pages it runs on. `*` means "anything", so `https://example.com/*` is the whole site |
| `@exclude` | Pages to skip |
| `@run-at` | When it runs: `document-start`, `document-body`, `document-end`, `document-idle` (the default) or `context-menu` (only when picked from the right-click menu) |
| `@grant` | Extra abilities it needs, such as `GM_setValue`. `none` means it runs as an ordinary part of the page |
| `@require` | Loads a library before your code |
| `@connect` | Other sites it needs to contact |

To remember something between visits, ask for the storage functions:

```js
// @grant        GM_getValue
// @grant        GM_setValue
```

```js
const visits = GM_getValue('visits', 0) + 1;
GM_setValue('visits', visits);
console.log('Visits so far:', visits);
```

You can see and change what a script has saved in the editor's **Values** tab. Dashboard >
**Help** lists every supported function.

## Update scripts

Scripts that came from a link are checked once a day. Change that under Dashboard > **Settings** >
**Updates**, or click **Check for updates** to do it now.

- If an update asks for more access than the version you have, Monkey Wrench asks you first.
- If you edit an installed script, its automatic updates stop so your changes aren't lost. To
  get them back, open the script and click **Resume updates (allow overwrite)**.

## Back up and undo

Three ways to save your scripts:

| Button | What you get | Good for |
| --- | --- | --- |
| **Export** | Everything: scripts, saved values, settings and order | Backups, moving to a new computer |
| **Export scripts…** | Just the `.user.js` files | Sharing, or a computer that can't sync |
| **Save**, next to a script | That one `.user.js` file | Sharing one script |

To restore a backup, drop the file on the dashboard or click **Import**.

> **Don't share a full backup.** It holds the values your scripts saved, which can include
> passwords and API keys. Share scripts with **Export scripts…** or **Save** instead, and check
> that there are no keys typed into the code itself.

Made a mess?

- **One script:** open it, go to **History**, pick an earlier version and press **Save**. The
  last 20 versions are kept.
- **After an import, a bulk update or a one-sided sync:** go to **Settings** >
  **Safety backups** and restore the one from just before it.

Safety backups live inside the extension, so removing Monkey Wrench removes them too. Use
**Export** now and then.

## Move from Tampermonkey or Violentmonkey

1. Export a `.zip` from the old one:
   - **Tampermonkey:** Utilities > Export > Zip
   - **Violentmonkey:** Settings > Backup > Export
2. Drop the `.zip` on the Monkey Wrench dashboard.
3. Turn off the old extension, so your scripts don't run twice.

Saved values, on/off switches and update links come along.

## Use it on more than one computer

Open Dashboard > **Sync** and pick one:

| Option | Good to know |
| --- | --- |
| **Browser sync** (called Firefox Sync in Firefox) | Easiest, but holds only about 100 KB and doesn't cross between Firefox and Chromium |
| **Google Drive** | Works across browsers. Needs a one-time setup of about 10 minutes, with steps on the page |
| **WebDAV** | Works across browsers. For Nextcloud, ownCloud, a NAS or similar. Use an app password and an `https` address |

Use the same option on each computer. Syncing merges both sides.

The synced copy includes your scripts' saved values, and Monkey Wrench doesn't encrypt it. If
some scripts store keys or passwords, turn off **Stored values** under **What to sync**.

**If a computer can't sync,** use **Export scripts…** on one and drop the file on the dashboard
of the other. **Changed since last export** picks only what's new.

## Stay safe

A userscript can read and change everything on the pages it runs on, including what you type.
So:

- Install scripts only from people and sites you trust.
- Read the install page. A script for one site shouldn't need to run on every site.
- Don't paste in code that a stranger tells you to run.
- For more control, turn on **Settings** > **Enforce @connect**. Scripts that use Monkey
  Wrench's request function can then reach only the sites they list, and you're asked about
  any others. It doesn't limit requests a script makes the way an ordinary web page does.

## Fix common problems

**No scripts run at all.** Open the dashboard and look for **Finish setting up Monkey Wrench**.
Then check that **Enabled** at the top is on. After a browser update, try **Settings** >
**Re-register**.

**One script doesn't run.** Click the 🔍 in the toolbar popup. It shows which scripts run on the
page. Tick **Also show scripts that don't match** to see why the others don't. Usually the script's `@match` doesn't fit the address, or the
site is switched off.

**It runs but does nothing.** The website may have changed since the script was written. Look
for an update, or press **F12** and check the **Console** for red errors.

**Nothing runs on certain pages.** Browsers don't allow extensions on their own settings pages
or their add-on stores.

**It disappeared from Firefox after a restart.** Regular Firefox doesn't keep unsigned add-ons.
See the [README](README.md#firefox-browsers-140-or-newer).

**Ladybird acts differently.** Ladybird is still in early development and that build uses
workarounds. On sites with strict security rules, some scripts can't reach the page's own code.
Try the script in another browser to see which one is at fault.

## Change Monkey Wrench itself

The [README](README.md#where-things-are) explains where the code is and how to build the
packages.
