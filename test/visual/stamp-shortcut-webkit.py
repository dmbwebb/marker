"""Verify the built Mac page's stamp shortcut without installing or writing git."""
import json
import pathlib
import shutil
import sys
import tempfile

from playwright.sync_api import sync_playwright

repo = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
root = pathlib.Path(tempfile.mkdtemp(prefix='marker-stamp-shortcut-'))
for source in ('macos/index.html', 'src/webview/styles.css', 'dist/macos/editor.js'):
    shutil.copy(repo / source, root)
checks = []
errors = []


def check(name, ok):
    checks.append({'name': name, 'pass': bool(ok)})
    print(('PASS ' if ok else 'FAIL ') + name, flush=True)


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(viewport={'width': 1000, 'height': 760})
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto((root / 'index.html').as_uri())
    page.wait_for_function('!!window.marker?.loadFile')
    page.evaluate('''() => {
      window.stamps = 0;
      window.webkit = {messageHandlers: {
        editor: {postMessage() {}},
        history: {async postMessage({op}) {
          if (op === 'status') return {git: 'tracked'};
          if (op === 'list') return [];
          if (op === 'stamp') { window.stamps++; return {ok: true, sha:'abc123456789'}; }
          return null;
        }}
      }};
      window.marker.loadFile('# Shortcut check\\n\\nKeep these words unchanged.', '');
    }''')
    page.locator('.cm-content').click()
    page.mouse.move(700, 500)
    page.wait_for_timeout(2300)
    check('rail starts hidden', page.locator('.cm-md-rail-shown').count() == 0)
    page.keyboard.press('Alt+Shift+KeyS')
    page.wait_for_function('window.stamps === 1')
    check('shortcut shows the rail', page.locator('.cm-md-rail-shown').count() == 1)
    check('stamp success is visible', 'Stamped abc1234' in page.locator('.cm-md-rail-toast').inner_text())
    icon = page.locator('[data-id="stamp"] .cm-md-rail-ico')
    check('stamp animates from the left', icon.evaluate('''el => {
      const animation = el.getAnimations().find(a => a.animationName === 'cm-md-rail-press');
      return !!animation && animation.effect.getKeyframes()[0].transform === 'translateX(-12px)';
    }'''))
    page.screenshot(path=str(out / 'stamp-shortcut.png'))
    page.wait_for_timeout(750)
    check('document remains unchanged', page.evaluate('window.marker.flushEdits()') == '# Shortcut check\n\nKeep these words unchanged.')
    page.emulate_media(reduced_motion='reduce')
    page.keyboard.press('Alt+Shift+KeyS')
    page.wait_for_function('window.stamps === 2')
    check('reduced motion keeps success without animation', icon.evaluate('el => el.getAnimations().length === 0'))
    browser.close()

check('no browser errors', not errors)
(out / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, indent=2) + '\n')
raise SystemExit(0 if all(item['pass'] for item in checks) else 1)
