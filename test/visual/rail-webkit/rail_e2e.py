"""Real-WebKit check of Marker's side rail (Playwright WebKit).

From the repo root:
  python3 test/visual/rail-webkit/rail_e2e.py <out dir for screenshots>
It bundles entry.ts (the Mac page shell with the rail on and stand-in Stamp and
Changes buttons) next to copies of macos/index.html, src/webview/styles.css and
macos/fonts/, as Marker.app loads them, then drives the rail with a real
pointer and keyboard: reveal and hide, tooltips, the Contents and Comments
panels, word count, the three fonts and a narrow window. It prints PASS/FAIL
per check, saves screenshots and exits nonzero on any failure or page error.
"""
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parents[2]
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='marker-rail-e2e-'))
OUT = pathlib.Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)

mathjax = json.loads((REPO / 'node_modules/mathjax-full/package.json').read_text())['version']
subprocess.run(
    ['node', '-e', f"""require('esbuild').buildSync({{
      entryPoints: ['test/visual/rail-webkit/entry.ts'], bundle: true, format: 'iife', platform: 'browser',
      target: 'es2022', outfile: {json.dumps(str(ROOT / 'editor.js'))},
      define: {{ PACKAGE_VERSION: {json.dumps(json.dumps(mathjax))} }} }})"""],
    cwd=REPO, check=True,
)
for src in ('macos/index.html', 'src/webview/styles.css'):
    shutil.copy(REPO / src, ROOT)
shutil.copytree(REPO / 'macos/fonts', ROOT / 'fonts')
DOC = (REPO / 'test/visual/comments-webkit/fixture.md').read_text()
errors: list[str] = []
checks: list[tuple[str, bool]] = []


def check(name: str, ok: bool, detail: object = '') -> None:
    checks.append((name, ok))
    print(('PASS ' if ok else 'FAIL ') + name + (f'  ({detail})' if detail != '' and not ok else ''))


def shot(page, name):
    page.wait_for_timeout(400)
    page.screenshot(path=str(OUT / f'{name}.png'))


def load(page, width, height=760, peek=False, font=None, query=''):
    page.set_viewport_size({'width': width, 'height': height})
    page.goto((ROOT / 'index.html').as_uri() + '?' + ('' if peek else 'peek=0&') + query)
    page.wait_for_function('!!(window.marker && window.marker.loadFile)')
    page.evaluate('([c, f]) => window.marker.loadFile(c, "", f ? { font: f } : {})', [DOC, font])
    page.wait_for_timeout(600)


def rail_shown(page) -> bool:
    return page.evaluate("document.querySelector('.cm-md-rail').classList.contains('cm-md-rail-shown')")


def center(page, selector):
    box = page.locator(selector).bounding_box()
    return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2


def geometry(page):
    """The rail's right edge and the leftmost text drawn in the visible document."""
    return page.evaluate("""() => {
      const rail = document.querySelector('.cm-md-rail').getBoundingClientRect();
      let textLeft = Infinity;
      for (const line of document.querySelectorAll('.cm-content .cm-line')) {
        const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          if (!n.data.trim()) continue;
          const r = document.createRange(); r.setStart(n, 0); r.setEnd(n, 1);
          const box = r.getBoundingClientRect();
          if (box.width && box.bottom > 0 && box.top < innerHeight) textLeft = Math.min(textLeft, box.left);
          break;
        }
      }
      const panel = document.querySelector('.cm-md-rail-panel');
      return { railRight: rail.right, railTop: rail.top, textLeft,
               panelRight: panel.hidden ? null : panel.getBoundingClientRect().right,
               scrollerLeft: document.querySelector('.cm-scroller').getBoundingClientRect().left };
    }""")


def font_of(page, selector):
    return page.evaluate('(s) => getComputedStyle(document.querySelector(s)).fontFamily', selector)


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(device_scale_factor=2)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: errors.append(f'console: {m.text}') if m.type == 'error' else None)

    # --- wide window, at rest ---
    load(page, 1200)
    page.mouse.move(700, 400)
    page.wait_for_timeout(200)
    check('rail is invisible at rest', not rail_shown(page)
          and page.evaluate("getComputedStyle(document.querySelector('.cm-md-rail')).opacity") == '0')
    check('no Contents toggle or comments pill in rail mode',
          page.locator('.cm-md-toc-toggle').count() == 0 and page.locator('.cm-md-comments-pill').count() == 0)
    shot(page, '01_rest_invisible')

    page.mouse.move(40, 400, steps=6)
    page.wait_for_timeout(350)
    check('pointer near the left edge reveals the rail', rail_shown(page))
    ids = page.evaluate("[...document.querySelectorAll('.cm-md-rail > *')].map(e => e.dataset.id || '·')")
    check('buttons in order with dot separators', ids == ['contents', 'comments', 'wordcount', '·', 'stamp', 'changes', '·', 'source', 'font'], ids)
    check('comments badge counts open threads', page.inner_text('[data-id="comments"] .cm-md-rail-badge') == '3')
    g = geometry(page)
    check('the rail sits about 16px below the top', abs(g['railTop'] - 16) <= 1, g)
    check('the rail never covers text (wide, comment margin)', g['railRight'] <= g['textLeft'], g)
    check('text starts at least 70px in, 25px clear of the buttons', g['textLeft'] >= 70, g)
    shot(page, '02_revealed')

    x, y = center(page, '[data-id="wordcount"]')
    page.mouse.move(x, y, steps=4)
    page.wait_for_timeout(250)
    check('no tooltip before the pause', page.locator('.cm-md-rail-tip-shown').count() == 0)
    page.wait_for_timeout(350)
    check('tooltip with its shortcut after ~420ms', page.inner_text('.cm-md-rail-tip').replace('\n', '') == 'Word count⌥⇧W')
    shot(page, '03_tooltip')
    x2, y2 = center(page, '[data-id="stamp"]')
    page.mouse.move(x2, y2, steps=3)
    page.wait_for_timeout(60)
    check('moving along the rail shows the next tooltip at once', page.inner_text('.cm-md-rail-tip').startswith('Stamp'))

    page.mouse.move(600, 400, steps=4)
    page.wait_for_timeout(450)
    check('still shown 450ms after leaving the zone', rail_shown(page))
    page.wait_for_timeout(600)
    check('hidden ~650ms after leaving the zone', not rail_shown(page))

    # typing hides it until the pointer moves
    page.mouse.move(40, 400, steps=4)
    page.wait_for_timeout(200)
    page.keyboard.press('ArrowDown')
    page.keyboard.type('x')
    page.wait_for_timeout(100)
    check('typing hides the rail at once', not rail_shown(page))
    page.mouse.move(43, 401)
    page.wait_for_timeout(100)
    check('a 4px nudge does not bring it back', not rail_shown(page))
    page.mouse.move(52, 404, steps=2)
    page.wait_for_timeout(100)
    check('moving 6px or more brings it back', rail_shown(page))
    page.keyboard.press('Backspace')
    page.mouse.move(40, 420, steps=3)  # Backspace was typing too
    page.wait_for_timeout(250)

    # --- Contents panel ---
    page.locator('[data-id="contents"]').click()
    page.wait_for_timeout(400)
    g = geometry(page)
    check('contents opens beside the document', page.locator('.cm-md-rail-panel-inline[data-panel="contents"]').count() == 1)
    check('the panel takes room: text starts right of it', g['panelRight'] is not None and g['textLeft'] >= g['panelRight'], g)
    items = page.locator('.cm-md-rail-panel .cm-md-toc-item')
    check('contents lists the headings', items.count() == 4, items.count())
    check('the current section is marked', page.locator('.cm-md-rail-panel .cm-md-toc-item[aria-current]').count() == 1)
    check('the editor keeps focus after pressing a rail button', page.evaluate("document.activeElement.classList.contains('cm-content')"))
    page.mouse.move(700, 400, steps=3)
    page.wait_for_timeout(1000)
    check('an open panel keeps the rail shown', rail_shown(page))
    page.locator('.cm-md-rail-panel .cm-md-toc-item', has_text='Next steps').click()
    page.wait_for_timeout(500)
    shot(page, '04_contents')
    check('choosing a section scrolls the document', page.evaluate("document.querySelector('.cm-scroller').scrollTop") > 100)
    check('choosing a section keeps a wide panel open', page.locator('.cm-md-rail-panel-open').count() == 1)

    # --- Comments panel ---
    page.locator('[data-id="comments"]').click()
    page.wait_for_timeout(400)
    check('comments replaces contents', page.locator('.cm-md-rail-panel[data-panel="comments"]').count() == 1)
    tabs = page.locator('.cm-md-rail-seg button').all_inner_texts()
    check('Open / Resolved tabs with counts', tabs == ['Open 3', 'Resolved 1'], tabs)
    check('three open threads listed', page.locator('.cm-md-cpanel-item').count() == 3)
    page.evaluate("document.querySelector('.cm-scroller').scrollTop = 0")
    # A row opens from its header; pressing its text selects (Comments design).
    page.locator('.cm-md-cpanel-item[data-id="c1"] .cm-md-cpanel-head').click()
    page.wait_for_timeout(500)
    check('choosing a thread opens its card', page.locator('.cm-md-comment-card-on[data-id="c1"]').count() == 1)
    check('the chosen thread is marked in the list', page.locator('.cm-md-cpanel-item-on[data-id="c1"]').count() == 1)
    shot(page, '05_comments')
    # the list keeps its elements (and keyboard focus) while typing elsewhere
    page.locator('.cm-content').click(position={'x': 300, 'y': 10})  # leaves c1: the list redraws once
    page.keyboard.press('End')
    page.wait_for_timeout(150)
    page.evaluate("document.querySelector('.cm-md-cpanel-item[data-id=\"c2\"]').dataset.probe = 'kept'")
    page.keyboard.type('zz')
    page.wait_for_timeout(150)
    check('typing elsewhere does not redraw the comments list',
          page.evaluate("document.querySelector('.cm-md-cpanel-item[data-id=\"c2\"]').dataset.probe") == 'kept')
    page.keyboard.press('Backspace')
    page.keyboard.press('Backspace')
    page.mouse.move(40, 420, steps=3)
    page.wait_for_timeout(200)
    page.locator('.cm-md-cpanel-item[data-id="c1"] .cm-md-cpanel-head').click()
    page.wait_for_timeout(300)
    page.locator('.cm-md-cpanel-cards').click()
    page.wait_for_timeout(400)
    check('hiding margin cards leaves the open thread under its text',
          page.locator('.cm-md-comment-card').count() == 1 and page.locator('.cm-md-comment-card-pop').count() == 1)
    check('hidden cards keep a count mark per thread', page.locator('.cm-md-comment-mark').count() == 3)
    shot(page, '05b_comments_cards_hidden')
    page.locator('.cm-md-rail-panel-close').click()
    page.keyboard.press('Escape')
    page.wait_for_timeout(300)
    check('with the panel closed, the marks still show where threads are',
          page.locator('.cm-md-comment-mark').count() == 3 and page.locator('.cm-md-comment-card').count() == 0)
    shot(page, '05c_cards_hidden_panel_closed')
    page.locator('.cm-md-comment-mark[data-id="c3"]').click()
    page.wait_for_timeout(400)
    check('a mark opens its thread as a popover', page.locator('.cm-md-comment-card-pop.cm-md-comment-card-on[data-id="c3"]').count() == 1)
    shot(page, '05d_cards_hidden_mark_opened')
    page.keyboard.press('Escape')
    page.mouse.move(40, 420, steps=3)
    page.wait_for_timeout(200)
    page.locator('[data-id="comments"]').click()
    page.wait_for_timeout(300)
    page.locator('.cm-md-cpanel-cards').click()
    page.wait_for_timeout(300)
    # At 1200px the open panel leaves the scroller under the 1120px card
    # width, so marks are right there; widen to see the margin come back.
    page.set_viewport_size({'width': 1500, 'height': 760})
    page.wait_for_timeout(400)
    marks, cards = page.locator('.cm-md-comment-mark').count(), page.locator('.cm-md-comment-card').count()
    check('showing the cards again brings back the margin', marks == 0 and cards == 3,
          {'marks': marks, 'cards': cards, 'scrollerWidth': page.evaluate("document.querySelector('.cm-scroller').clientWidth")})
    page.set_viewport_size({'width': 1200, 'height': 760})
    page.wait_for_timeout(400)
    page.locator('.cm-md-rail-seg button', has_text='Resolved').click()
    page.wait_for_timeout(300)
    check('Resolved tab lists the resolved thread', page.locator('.cm-md-cpanel-item-resolved').count() == 1)
    page.locator('.cm-md-rail-seg button', has_text='Open').click()
    page.keyboard.press('Escape')  # closes the open thread first
    page.keyboard.press('Escape')
    page.wait_for_timeout(300)
    check('Escape closes the panel', page.locator('.cm-md-rail-panel-open').count() == 0)

    # --- Word count ---
    page.mouse.move(40, 400, steps=3)
    page.wait_for_timeout(200)
    page.locator('[data-id="wordcount"]').click()
    page.wait_for_timeout(350)
    check('Word count shows the pill', page.locator('.cm-md-wordcount-shown').count() == 1)
    check('its button is pressed', page.locator('[data-id="wordcount"].cm-md-rail-btn-on').count() == 1)
    shot(page, '06_wordcount')
    page.locator('[data-id="comments"]').click()
    page.wait_for_timeout(350)
    pill = page.locator('.cm-md-wordcount').bounding_box()
    panel = page.locator('.cm-md-rail-panel').bounding_box()
    check('the pill moves right of an open panel', pill['x'] >= panel['x'] + panel['width'], (pill, panel))
    shot(page, '06b_wordcount_panel')
    page.locator('.cm-md-rail-panel-close').click()
    page.keyboard.press('Alt+Shift+KeyW')
    page.wait_for_timeout(250)
    check('⌥⇧W hides it and the button follows', page.locator('.cm-md-wordcount-shown').count() == 0
          and page.locator('[data-id="wordcount"].cm-md-rail-btn-on').count() == 0)

    # --- Font ---
    page.mouse.move(40, 400, steps=3)
    page.wait_for_timeout(200)
    page.locator('[data-id="font"]').click()
    page.wait_for_timeout(300)
    check('font popover with three tiles', page.locator('.cm-md-rail-pop .cm-md-font-tile').count() == 3)
    clipped = page.evaluate("""() => [...document.querySelectorAll('.cm-md-font-tile')].filter(tile => {
      const t = tile.getBoundingClientRect(), n = tile.querySelector('.cm-md-font-name').getBoundingClientRect();
      const p = document.querySelector('.cm-md-rail-pop').getBoundingClientRect();
      return n.left < t.left + 2 || n.right > t.right - 2 || t.left < p.left || t.right > p.right;
    }).map(t => t.dataset.font)""")
    check('every font name fits inside its tile and the popover', clipped == [], clipped)
    shot(page, '07_font_popover')
    page.locator('.cm-md-font-tile-serif').click()
    page.wait_for_timeout(300)
    check('New York applies to the document', 'ui-serif' in font_of(page, '.cm-content'), font_of(page, '.cm-content'))
    check('headings follow the document font', 'ui-serif' in font_of(page, '.cm-md-h1, .cm-content .cm-line'))
    check('code stays monospace', 'SF Mono' in font_of(page, '.cm-md-codeblock') or 'monospace' in font_of(page, '.cm-md-codeblock'),
          font_of(page, '.cm-md-codeblock'))
    shot(page, '08_font_serif_popover')
    page.locator('.cm-md-font-tile-anthropic').click()
    page.wait_for_timeout(500)
    check('Anthropic Sans loads from the bundle', page.evaluate("document.fonts.check('18px \"Anthropic Sans\"')"))
    check('font choices are reported for the host to store',
          page.evaluate('window.railTest.fontChanges') == ['serif', 'anthropic'])
    page.keyboard.press('Escape')
    page.wait_for_timeout(250)
    check('Escape closes the popover', page.locator('.cm-md-rail-pop').count() == 0)
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+t')
    page.wait_for_timeout(250)
    check('Command+T opens the font picker with the keyboard on the current font',
          page.evaluate("document.activeElement?.dataset.font") == 'anthropic',
          page.evaluate("document.activeElement?.className"))
    page.keyboard.press('ArrowUp')
    page.wait_for_timeout(200)
    check('an arrow applies the next font at once', 'ui-serif' in font_of(page, '.cm-content'), font_of(page, '.cm-content'))
    page.keyboard.press('ArrowDown')
    page.keyboard.press('Enter')
    page.wait_for_timeout(250)
    check('Return keeps the font and goes back to the text',
          page.locator('.cm-md-rail-pop').count() == 0
          and page.evaluate("document.activeElement?.classList.contains('cm-content')")
          and 'Anthropic' in font_of(page, '.cm-content'))
    page.mouse.move(700, 400, steps=3)
    check('bullets keep the system font in Anthropic Sans', 'Anthropic' not in font_of(page, '.cm-md-bullet-glyph'),
          font_of(page, '.cm-md-bullet-glyph'))
    shot(page, '09_font_anthropic')
    page.mouse.move(40, 400, steps=3)
    page.locator('[data-id="font"]').click()
    page.locator('.cm-md-font-tile-system').click()
    page.mouse.click(700, 300)
    page.wait_for_timeout(300)
    check('an outside click closes the popover', page.locator('.cm-md-rail-pop').count() == 0)
    check('System restores the default font', 'ui-serif' not in font_of(page, '.cm-content') and 'Anthropic' not in font_of(page, '.cm-content'))
    page.mouse.move(700, 400)
    page.wait_for_timeout(1100)
    shot(page, '10_font_system')

    # a stored font opens with the document
    load(page, 1200, font='serif')
    check('a stored font applies on open', 'ui-serif' in font_of(page, '.cm-content'))

    # --- stamp pulse and toast (stand-in Stamp button) ---
    page.mouse.move(700, 400)
    page.evaluate("window.marker.runRail('stamp')")
    page.wait_for_timeout(150)
    check('a menu command shows the rail while the button reacts', rail_shown(page))
    check('toast shows', page.locator('.cm-md-rail-toast-shown').count() == 1)
    shot(page, '11_stamp_toast')

    # --- peek on open ---
    load(page, 1200, peek=True)
    page.mouse.move(700, 400)
    check('peeks when the document opens', rail_shown(page))
    page.wait_for_timeout(1700)
    check('and hides after ~1.6s', not rail_shown(page))

    # --- narrow window ---
    load(page, 700)
    page.mouse.move(30, 300, steps=4)
    page.wait_for_timeout(350)
    g = geometry(page)
    check('narrow: the editor pads so the rail never covers text', g['railRight'] <= g['textLeft'], g)
    check('narrow: text starts at least 70px in', g['textLeft'] >= 70, g)
    shot(page, '12_narrow')
    page.locator('[data-id="contents"]').click()
    page.wait_for_timeout(400)
    check('narrow: the panel lies over the document', page.locator('.cm-md-rail-panel-overlay').count() == 1)
    shot(page, '13_narrow_contents')
    page.locator('.cm-md-rail-panel .cm-md-toc-item', has_text='Open questions').click()
    page.wait_for_timeout(400)
    check('narrow: choosing a section closes the panel', page.locator('.cm-md-rail-panel-open').count() == 0)
    page.mouse.move(30, 300, steps=3)
    page.wait_for_timeout(200)
    page.locator('[data-id="contents"]').click()
    page.wait_for_timeout(300)
    page.mouse.click(560, 400)
    page.wait_for_timeout(300)
    check('narrow: a click on the document it covers closes the panel', page.locator('.cm-md-rail-panel-open').count() == 0)
    check('narrow: and that click still places the caret', page.evaluate("document.activeElement.classList.contains('cm-content')"))

    # find bar docked across a narrow editor pushes the rail down
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+f')
    page.wait_for_timeout(300)
    page.mouse.move(30, 300, steps=3)
    page.wait_for_timeout(300)
    find = page.locator('.cm-md-find').bounding_box()
    rail = page.locator('.cm-md-rail').bounding_box()
    check('the rail moves below a docked find bar', rail['y'] >= find['y'] + find['height'], (rail, find))
    shot(page, '14_narrow_find')

    # medium width with comments margin: text never under the rail
    for w in (900, 1000, 1100, 1300):
        load(page, w)
        page.mouse.move(30, 300, steps=3)
        page.wait_for_timeout(250)
        g = geometry(page)
        check(f'{w}px: text starts at least 70px in, clear of the rail', g['railRight'] <= g['textLeft'] and g['textLeft'] >= 70, g)
    check('1300px: a wide window needs no padding', page.evaluate("document.querySelector('.cm-scroller').style.paddingLeft") == '')

    # --- keyboard ---
    load(page, 1200)
    page.mouse.move(700, 400)
    page.locator('.cm-content').click(position={'x': 300, 'y': 200})
    page.wait_for_timeout(200)
    page.keyboard.press('Alt+F10')
    page.wait_for_timeout(300)
    check('Option+F10 moves the keyboard into the rail', page.evaluate("document.activeElement.dataset.id") == 'contents')
    check('focus shows the rail', page.evaluate("getComputedStyle(document.querySelector('.cm-md-rail')).opacity") == '1')
    check('a focused button shows its tooltip', page.inner_text('.cm-md-rail-tip') == 'Contents')
    page.keyboard.press('ArrowDown')
    page.keyboard.press('ArrowDown')
    page.wait_for_timeout(200)
    check('arrow keys move along the rail', page.evaluate("document.activeElement.dataset.id") == 'wordcount')
    shot(page, '15_keyboard_focus')
    page.keyboard.press('Enter')
    page.wait_for_timeout(250)
    check('Enter runs the button', page.locator('.cm-md-wordcount-shown').count() == 1)
    page.keyboard.press('Enter')
    page.keyboard.press('Escape')
    page.wait_for_timeout(250)
    check('Escape returns to the document', page.evaluate("document.activeElement.classList.contains('cm-content')"))
    page.wait_for_timeout(400)
    check('and the rail hides again', page.evaluate("getComputedStyle(document.querySelector('.cm-md-rail')).opacity") == '0')
    page.locator('.cm-content').click(position={'x': 300, 'y': 200})
    page.keyboard.press('Shift+Tab')
    page.wait_for_timeout(200)
    check('Shift+Tab from the text reaches the rail', page.evaluate("document.activeElement.classList.contains('cm-md-rail-btn')"))
    page.keyboard.press('Escape')

    # --- an unavailable button's tooltip ---
    load(page, 1200, query='nogit=1')
    page.mouse.move(40, 400, steps=3)
    page.wait_for_timeout(200)
    x, y = center(page, '[data-id="stamp"]')
    page.mouse.move(x, y, steps=3)
    page.wait_for_timeout(600)
    check('a disabled button says why, in full', page.inner_text('.cm-md-rail-tip') == 'Stamp: not in a git repository'
          and page.locator('.cm-md-rail-tip .cm-md-rail-tip-note').count() == 0)
    shot(page, '16_disabled_tooltip')

    browser.close()

for e in errors:
    print('ERROR', e)
failed = [name for name, ok in checks if not ok]
print(f'{len(checks) - len(failed)}/{len(checks)} checks passed; screenshots in {OUT}')
sys.exit(1 if failed or errors else 0)
