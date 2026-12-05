"""Real WebKit regression checks; optional bundle argument tests the old install."""
import json
import pathlib
import shutil
import sys
import tempfile
from playwright.sync_api import sync_playwright

repo = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
root = pathlib.Path(tempfile.mkdtemp(prefix='marker-editing-webkit-'))
bundle = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else None
sources = [bundle / 'index.html', bundle / 'styles.css', bundle / 'editor.js'] if bundle else [repo / 'macos/index.html', repo / 'src/webview/styles.css', repo / 'dist/macos/editor.js']
for src in sources:
    shutil.copy(src, root / src.name)
checks = []
errors = []
block = '\n\n<!-- Comments (Marker)\nc1 on "words"\n  Duncan: Check this.\n-->\n'
body = 'Some <!--c1-->words<!--/c1-->.'

def check(name, result):
    checks.append({'name': name, 'pass': bool(result)})
    print(('PASS ' if result else 'FAIL ') + name, flush=True)

with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(viewport={'width': 1320, 'height': 860}, device_scale_factor=2)
    page.on('pageerror', lambda e: errors.append(str(e)))

    def load(doc, width=1320):
        page.set_viewport_size({'width': width, 'height': 860})
        page.goto((root / 'index.html').as_uri())
        page.wait_for_function('!!window.marker?.loadFile')
        page.evaluate('(doc) => window.marker.loadFile(doc, "")', doc)
        page.wait_for_timeout(400)

    def doc():
        return page.evaluate('window.marker.flushEdits()')

    for width in (700, 1000, 1320, 1600):
        load(body + block, width)
        box = page.locator('.cm-content').bounding_box()
        check(f'commented text centred at {width}px', abs(box['x'] + box['width'] / 2 - width / 2) < 1)
        if width == 1320:
            page.screenshot(path=str(out / 'centred-comments.png'))

    load(body + block)
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+Shift+KeyC')
    page.wait_for_timeout(150)
    check('CmdShiftC hides margin cards', page.locator('.cm-md-comments-margin').count() == 0)
    page.keyboard.press('Meta+Shift+KeyC')
    page.wait_for_timeout(150)
    check('CmdShiftC restores margin cards', page.locator('.cm-md-comments-margin').count() == 1)

    load('# Title\n\n## Next\n\nText')
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+/')
    page.wait_for_timeout(100)
    check('Cmd/ opens sidebar', page.locator('.cm-md-rail-panel-open').count() == 1)
    page.keyboard.press('Meta+/')
    check('Cmd/ closes sidebar without editing', page.locator('.cm-md-rail-panel-open').count() == 0 and doc() == '# Title\n\n## Next\n\nText')

    load('')
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+b')
    check('empty bold is not a horizontal rule', doc() == '****' and page.locator('.cm-md-hr').count() == 0)
    page.keyboard.type('Bold')
    check('empty bold accepts its text', doc() == '**Bold**')
    page.screenshot(path=str(out / 'bold-entry.png'))

    load('1. ')
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+ArrowRight')
    before = page.locator('.cm-md-ordered').bounding_box()
    page.keyboard.type('Item')
    after = page.locator('.cm-md-ordered').bounding_box()
    check('numbered marker does not move after first typed character', abs(after['x'] - before['x']) < 1)

    load(body + block)
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+ArrowDown')
    page.keyboard.press('Enter')
    page.keyboard.type('Next line')
    check('Enter on last visible line creates a real next line', '.\nNext line\n\n<!-- Comments' in doc())
    page.screenshot(path=str(out / 'final-line.png'))

    load('<!--c1-->Some **bold words** here.<!--/c1-->' + block)
    check('paragraph comment preserves bold', page.locator('.cm-md-bold').count() > 0)
    page.screenshot(path=str(out / 'commented-bold.png'))

    load('Start here\n\nSome **bold words** in this paragraph.\n\n# Heading below\n\nLast text.')
    first = page.locator('.cm-line').first.bounding_box()
    heading = page.locator('.cm-md-h1').bounding_box()
    page.mouse.move(first['x'] + 5, first['y'] + first['height'] / 2)
    page.mouse.down()
    page.mouse.move(heading['x'] + heading['width'] - 4, heading['y'] + heading['height'] / 2, steps=10)
    during = page.locator('.cm-md-h1').bounding_box()
    check('drag selection does not reveal markers before release', '**' not in page.inner_text('.cm-content') and '# Heading' not in page.inner_text('.cm-content'))
    check('heading geometry stays fixed while dragging', abs(during['y'] - heading['y']) < 1)
    page.screenshot(path=str(out / 'during-selection.png'))
    page.mouse.up()
    page.wait_for_timeout(100)
    check('release reveals selected markup', '**' in page.inner_text('.cm-content'))
    page.screenshot(path=str(out / 'after-selection.png'))
    browser.close()

check('no browser errors', not errors)
(out / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, indent=2) + '\n')
raise SystemExit(0 if all(c['pass'] for c in checks) else 1)
