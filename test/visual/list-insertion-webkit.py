"""Exercise Enter/Tab list insertion in real WebKit, optionally from an install.

Usage: python list-insertion-webkit.py OUTPUT_DIR [APP_CONTENTS_RESOURCES]
Build with npm run build first when testing the worktree.
"""
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright

repo = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
root = pathlib.Path(tempfile.mkdtemp(prefix='marker-list-insertion-'))
bundle = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else None
sources = ([bundle / name for name in ('index.html', 'styles.css', 'editor.js')] if bundle else
           [repo / 'macos/index.html', repo / 'src/webview/styles.css', repo / 'dist/macos/editor.js'])
for source in sources:
    shutil.copy(source, root / source.name)

cases = [
    ('bullets', '- XXXX\n   - YYYY\n   - ZZZZZ', '- XXXX\n  - \n   - YYYY\n   - ZZZZZ'),
    ('numbered', '1. XXXX\n   1. YYYY\n   2. ZZZZZ\n2. next', '1. XXXX\n   1. \n   2. YYYY\n   3. ZZZZZ\n2. next'),
    ('wide-numbered', '10. XXXX\n    1. YYYY\n    2. ZZZZZ', '10. XXXX\n    1. \n    2. YYYY\n    3. ZZZZZ'),
    ('tasks', '- [x] XXXX\n  - [ ] YYYY\n  - [x] ZZZZZ', '- [x] XXXX\n  - [ ] \n  - [ ] YYYY\n  - [x] ZZZZZ'),
    ('mixed', '- XXXX\n  1. YYYY\n  2. ZZZZZ', '- XXXX\n  - \n  1. YYYY\n  2. ZZZZZ'),
    ('nested', '- outer\n  - XXXX\n    - YYYY\n    - ZZZZZ', '- outer\n  - XXXX\n    - \n    - YYYY\n    - ZZZZZ'),
    ('tabs', '- XXXX\n\t- YYYY\n\t- ZZZZZ', '- XXXX\n\t- \n\t- YYYY\n\t- ZZZZZ'),
]
checks = []
errors = []


def check(name, actual, expected):
    result = {'name': name, 'pass': actual == expected, 'actual': actual, 'expected': expected}
    checks.append(result)
    print(('PASS ' if result['pass'] else 'FAIL ') + json.dumps(result), flush=True)


try:
    with sync_playwright() as p:
        browser = p.webkit.launch(timeout=30000)
        page = browser.new_page(viewport={'width': 900, 'height': 600}, device_scale_factor=2)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto((root / 'index.html').as_uri())
        page.wait_for_function('!!window.marker?.loadFile')
        for name, before, after in cases:
            page.evaluate('''doc => {
                window.marker.loadFile(doc, '');
                const view = document.querySelector('.cm-content').cmTile.view;
                view.dispatch({selection: {anchor: doc.indexOf('XXXX') + 4}});
                view.focus();
            }''', before)
            page.keyboard.press('Enter')
            after_enter = page.evaluate('window.marker.flushEdits()')
            page.keyboard.press('Tab')
            check(name + ': indent', page.evaluate('window.marker.flushEdits()'), after)
            page.keyboard.press('Meta+z')
            check(name + ': undo', page.evaluate('window.marker.flushEdits()'), after_enter)
            page.keyboard.press('Meta+Shift+z')
            check(name + ': redo', page.evaluate('window.marker.flushEdits()'), after)
            page.keyboard.press('Shift+Tab')
            check(name + ': outdent', page.evaluate('window.marker.flushEdits()'), after_enter)
            page.keyboard.press('Tab')
            page.keyboard.type('NEW')
            check(name + ': type', page.evaluate('window.marker.flushEdits()'), after.replace(' \n', ' NEW\n', 1))
            page.screenshot(path=str(out / (name + '.png')))
        browser.close()
finally:
    subprocess.run(['trash', str(root)], check=True)

(out / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, indent=2) + '\n')
raise SystemExit(0 if all(item['pass'] for item in checks) and not errors else 1)
