#!/usr/bin/env python3
"""Package Monkey Wrench for Chromium, Firefox and Ladybird. Needs only Python 3.

Usage: python3 build.py [chromium] [firefox] [ladybird]   (no names = all three)
Packages are written to dist/.
"""
import json
import pathlib
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent

# Each build is these folders layered in order; later ones win.
LAYERS = {
    'chromium': ['shared', 'browsers/chromium'],
    'firefox': ['shared', 'browsers/firefox'],
    'ladybird': ['shared', 'browsers/firefox', 'browsers/ladybird'],
}

# Small edits that only the Ladybird build needs: file -> [(old, new)].
# The build stops if "old" is not found exactly once, so a change to the shared
# code can't silently drop one of these.
LADYBIRD_EDITS = {
    'src/background.js': [
        ('const B = browser;\n', 'const B = MWLB.browser;\n'),
    ],
    'src/connect-ask.js': [
        ('\nB.windows.onRemoved.addListener(', '\nif (B.windows) B.windows.onRemoved.addListener('),
    ],
    'src/platform/firefox.js': [
        ("  name: 'firefox',\n",
         "  name: 'firefox',\n"
         '  // 0.7.3: Ladybird may not give content scripts window.wrappedJSObject, so register the page\n'
         '  // helper. The GM runtime only uses it when wrappedJSObject is missing.\n'
         '  needsBridge: true,\n'),
    ],
    'CHANGELOG.md': [
        ('## 0.7.1\n',
         '## 0.7.3 (Ladybird)\n\n'
         "- Scripts with GM grants can use unsafeWindow and page methods on elements (YouTube's player) "
         'when Ladybird has no wrappedJSObject. Turns on the existing page helper. Not on sites whose '
         'CSP blocks injected scripts.\n\n## 0.7.1\n'),
    ],
}


def collect(name):
    files = {}
    for layer in LAYERS[name]:
        base = ROOT / layer
        for path in sorted(base.rglob('*')):
            if path.is_file():
                files[path.relative_to(base).as_posix()] = path.read_bytes()
    if name == 'ladybird':
        for file, edits in LADYBIRD_EDITS.items():
            text = files[file].decode('utf-8')
            for old, new in edits:
                if text.count(old) != 1:
                    sys.exit(f'ladybird: expected this once in {file}, found {text.count(old)}: {old!r}')
                text = text.replace(old, new)
            files[file] = text.encode('utf-8')
    return files


def main():
    names = sys.argv[1:] or list(LAYERS)
    for name in names:
        if name not in LAYERS:
            sys.exit(f'unknown browser: {name} (choose from {", ".join(LAYERS)})')
    versions = {n: json.loads((ROOT / 'browsers' / n / 'manifest.json').read_text('utf-8'))['version']
                for n in LAYERS}
    if len(set(versions.values())) != 1:
        sys.exit(f'versions differ between manifests: {versions}')

    dist = ROOT / 'dist'
    dist.mkdir(exist_ok=True)
    for name in names:
        ext = 'zip' if name == 'chromium' else 'xpi'
        prefix = 'monkey-wrench-chromium/' if name == 'chromium' else ''
        out = dist / f'monkey-wrench-{versions[name]}-{name}.{ext}'
        files = collect(name)
        with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
            for file in sorted(files):
                # Fixed date, so the same source always gives the same package.
                info = zipfile.ZipInfo(prefix + file, (2026, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                z.writestr(info, files[file])
        print(f'{out.relative_to(ROOT)}  ({len(files)} files)')


if __name__ == '__main__':
    main()
