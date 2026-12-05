"""Type through Cmd+B in real WebKit; optional bundle directory checks an install."""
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
root = pathlib.Path(tempfile.mkdtemp(prefix='marker-bold-webkit-'))
bundle = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else None
sources = ([bundle / name for name in ('index.html', 'styles.css', 'editor.js')] if bundle else
           [repo / 'macos/index.html', repo / 'src/webview/styles.css', repo / 'dist/macos/editor.js'])
for source in sources:
    shutil.copy(source, root / source.name)
checks = []
errors = []

try:
    with sync_playwright() as p:
        browser = p.webkit.launch(timeout=30000)
        page = browser.new_page(viewport={'width': 1000, 'height': 700}, device_scale_factor=2)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto((root / 'index.html').as_uri())
        page.wait_for_function('!!window.marker?.loadFile')
        page.evaluate('window.marker.loadFile("", "")')
        page.locator('.cm-content').click()
        page.keyboard.press('Meta+b')
        typed = ''
        for character in 'Hello my name is ':
            page.keyboard.type(character)
            typed += character
            result = page.evaluate('''() => ({
              markdown: window.marker.flushEdits(),
              bold: document.querySelector('.cm-md-bold')?.textContent ?? null,
              weight: document.querySelector('.cm-md-bold') ?
                getComputedStyle(document.querySelector('.cm-md-bold')).fontWeight : null
            })''')
            ok = (result['markdown'] == '**' + typed + '**' and result['bold'] == typed
                  and int(result['weight'] or 0) >= 600)
            checks.append({'typed': typed, 'pass': ok, **result})
            print(('PASS ' if ok else 'FAIL ') + json.dumps(checks[-1]), flush=True)
            if character == ' ':
                page.screenshot(path=str(out / f'after-{len(typed)}-characters.png'))
        page.keyboard.press('ArrowRight')
        page.keyboard.press('ArrowRight')
        checks.append({'name': 'leaving the span restores normal Markdown rendering',
                       'pass': page.locator('.cm-md-bold').count() == 0})
        browser.close()
finally:
    subprocess.run(['trash', str(root)], check=True)

(out / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, indent=2) + '\n')
raise SystemExit(0 if all(check['pass'] for check in checks) and not errors else 1)
