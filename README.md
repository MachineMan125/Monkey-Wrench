# Monkey Wrench

A userscript manager in the style of Tampermonkey and Violentmonkey, with builds for
Chromium, Firefox and Ladybird. What changed in each version is in
[`shared/CHANGELOG.md`](shared/CHANGELOG.md).

**New here? Read the [how-to guide](HOWTO.md)** for installing, using and writing scripts.

## Get the packages

Actions tab > **Package Monkey Wrench** > **Run workflow**. When it finishes, download
`monkey-wrench` at the bottom of the run and unzip it. All three packages are inside.

Or build them on your computer. It only needs Python 3, and the packages land in `dist/`:

    python3 build.py

## Install

Export a backup from Monkey Wrench before you update.

### Chromium browsers (120 or newer)

1. Unzip `monkey-wrench-<version>-chromium.zip` into a folder you'll keep.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the `monkey-wrench-chromium` folder.
4. Chrome 138 and newer: open the extension's **Details** and turn on **Allow user scripts**.

To update, replace the files in that same folder and click the reload arrow.

### Firefox browsers (140 or newer)

The add-on is unsigned, so regular Firefox won't keep it installed. Use a browser that lets you
set `xpinstall.signatures.required` to `false` in `about:config`, such as Ironwood.

1. Open `about:addons`, then the gear menu > **Install Add-on From File**.
2. Pick `monkey-wrench-<version>-firefox.xpi`.
3. Allow the user scripts permission when Monkey Wrench asks for it.

### Ladybird

1. Menu > Extensions > **Install from file**, then pick `monkey-wrench-<version>-ladybird.xpi`.
2. Tick **I trust this extension**, since it's unsigned.

## Where things are

| Path | What it is |
| --- | --- |
| `shared/` | Code every browser uses. Most changes go here. |
| `browsers/chromium/` | Chromium manifest and platform code |
| `browsers/firefox/` | Firefox manifest and platform code |
| `browsers/ladybird/` | Ladybird manifest and shim, layered on top of the Firefox build |
| `build.py` | Puts the packages together. Also holds the few one-line edits only Ladybird needs. |

For a new version, change `version` in all three `manifest.json` files (the build stops if they
don't match) and add an entry to the changelog.

## Keep out of this repo

Monkey Wrench backups. They include the values your scripts have saved, which can be API keys.

## No warranty or support

Monkey Wrench is a personal project, shared as is. It comes with no warranty, and I can't promise
support, fixes or updates. Back up your scripts before you install or update, and use it at your
own risk.

Userscripts are written by other people. I don't review them and I'm not responsible for what
they do.

## License

[MIT](LICENSE). The bundled libraries (acorn, CodeMirror and fflate) keep their own licenses,
which are next to them in `shared/vendor/`.
