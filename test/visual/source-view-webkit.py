"""Real-WebKit check of Source view on the built Mac page (Playwright WebKit).

From the repo root, after `node esbuild.js`:
  python3 test/visual/source-view-webkit.py <out dir for screenshots> [Resources dir]
It copies macos/index.html, src/webview/styles.css, dist/macos/editor.js and
macos/fonts/ as Marker.app loads them (or an installed app's Contents/Resources
when given), stands in for Swift's editor and history handlers (never git), and
drives the rail's Source button, Command+Option+U, editing and undo across the
switch, the caret held on screen, comments and the changes view. Prints
PASS/FAIL per check, saves screenshots, exits nonzero on any failure or page error.
"""
import json
import pathlib
import shutil
import sys
import tempfile

from playwright.sync_api import sync_playwright

REPO = pathlib.Path(__file__).resolve().parents[2]
OUT = pathlib.Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='marker-source-view-'))
if len(sys.argv) > 2:
    res = pathlib.Path(sys.argv[2])
    for name in ('index.html', 'styles.css', 'editor.js'):
        shutil.copy(res / name, ROOT)
    shutil.copytree(res / 'fonts', ROOT / 'fonts')
else:
    for src in ('macos/index.html', 'src/webview/styles.css', 'dist/macos/editor.js'):
        shutil.copy(REPO / src, ROOT)
    shutil.copytree(REPO / 'macos/fonts', ROOT / 'fonts')

FILLER = '\n\n'.join(
    f'Paragraph {i} keeps the reader going with **bold words**, a [link](https://example.org/{i}) and plain text '
    'long enough to wrap across more than one line in the centred column.'
    for i in range(1, 31))
DOC = f'''---
title: Fieldwork notes
tags: [pilot, survey]
---

# Fieldwork notes

The <!--c1-->response rate<!--/c1--> held at **82%** after the second visit.

## Evidence

| Village | Visits | Rate |
| --- | --- | --- |
| Northfield | 2 | 82% |
| Southbank | 3 | 77% |

- [ ] Recode the second wave
- [x] Send the memo

{FILLER}

## Next steps

Write it up.

<!-- Comments (Marker)
c1 on "response rate"
  Duncan 2026-11-06 10:02: Weighted or raw?
-->
'''

errors: list[str] = []
checks: list[tuple[str, bool]] = []


def check(name: str, ok: bool, detail: object = '') -> None:
    checks.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name + (f'  ({detail})' if detail != '' and not ok else ''), flush=True)


def shot(page, name: str) -> None:
    page.wait_for_timeout(300)
    page.screenshot(path=str(OUT / f'{name}.png'))


def load(page, width: int, height: int = 820) -> None:
    page.set_viewport_size({'width': width, 'height': height})
    page.goto((ROOT / 'index.html').as_uri())
    page.wait_for_function('!!(window.marker && window.marker.loadFile)')
    page.evaluate('''doc => {
      window.saves = [];
      window.webkit = {messageHandlers: {
        editor: {postMessage(m) { if (m.type === 'save') window.saves.push(m.content); }},
        history: {async postMessage({op}) {
          if (op === 'status') return {git: 'tracked'};
          if (op === 'list') return [];
          return null;
        }},
      }};
      window.marker.loadFile(doc, '');
    }''', DOC)
    page.wait_for_timeout(700)


def source_on(page) -> bool:
    return page.locator('.cm-editor.cm-md-source').count() == 1


def reveal_rail(page) -> None:
    page.mouse.move(400, 400)
    page.mouse.move(24, 300, steps=4)
    page.wait_for_selector('.cm-md-rail-shown')


def to_end(page) -> None:
    # CodeMirror draws only what is in view: scroll there before looking.
    page.evaluate("(() => { const s = document.querySelector('.cm-scroller'); s.scrollTop = s.scrollHeight; })()")
    page.wait_for_timeout(250)
    page.evaluate("(() => { const s = document.querySelector('.cm-scroller'); s.scrollTop = s.scrollHeight; })()")
    page.wait_for_timeout(150)


def caret_top(page) -> float:
    return page.evaluate("document.querySelector('.cm-cursor-primary')?.getBoundingClientRect().top ?? NaN")


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page()
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.emulate_media(reduced_motion='reduce')

    load(page, 1000)
    shot(page, '1-rendered')
    text = page.locator('.cm-content').inner_text()
    check('starts rendered: syntax and comment plumbing hidden', '**' not in text and '<!--' not in text and not source_on(page), text[:120])

    reveal_rail(page)
    order = page.evaluate("[...document.querySelectorAll('.cm-md-rail-btn')].map(b => b.dataset.id)")
    check('Source sits in the style group, before Font', order[-2:] == ['source', 'font'], order)
    page.locator('.cm-md-rail-btn[data-id="source"]').hover()
    page.wait_for_selector('.cm-md-rail-tip-shown')
    check('tooltip names it with its shortcut', page.locator('.cm-md-rail-tip').inner_text().replace('\n', '') == 'Source⌘⌥U',
          page.locator('.cm-md-rail-tip').inner_text())
    page.locator('.cm-md-rail-btn[data-id="source"]').click()
    page.wait_for_timeout(200)
    shot(page, '2-source')
    check('the button switches to Source view', source_on(page))
    text = page.locator('.cm-content').inner_text()
    check('Source shows the raw file: syntax, front matter, markers and table',
          all(s in text for s in ('**82%**', 'title: Fieldwork notes', '<!--c1-->', '| --- |')), text[:200])
    font = page.evaluate("getComputedStyle(document.querySelector('.cm-content')).fontFamily")
    check('in the code font', 'mono' in font.lower(), font)
    check('no widgets, comment margin or rendered table', page.locator('.cm-md-table-widget, .cm-md-comments-host, .cm-md-checkbox').count() == 0)
    check('the button shows pressed', page.locator('.cm-md-rail-btn[data-id="source"]').get_attribute('aria-pressed') == 'true')
    font_btn = page.locator('.cm-md-rail-btn[data-id="font"]')
    check('Font is dimmed, with the reason', font_btn.get_attribute('aria-disabled') == 'true')
    font_btn.hover()
    page.wait_for_timeout(100)
    check('Font tooltip says why', 'Source view uses the code font' in page.locator('.cm-md-rail-tip').inner_text(),
          page.locator('.cm-md-rail-tip').inner_text())
    clear = page.evaluate('''() => {
      const ed = document.querySelector('.cm-editor').getBoundingClientRect();
      const line = document.querySelector('.cm-line').getBoundingClientRect();
      return line.left - ed.left;
    }''')
    check('text keeps at least 70px clear of the rail', clear >= 70, clear)
    check('document focus kept by the button', page.evaluate("document.activeElement === document.querySelector('.cm-content')"))

    # Typing in Source saves like any edit, and undo crosses the switch.
    to_end(page)
    check('and the comment block at the end', '<!-- Comments (Marker)' in page.locator('.cm-content').inner_text())
    saves_before = page.evaluate('window.saves.length')
    page.locator('.cm-line', has_text='Write it up.').click()
    page.keyboard.press('End')
    page.keyboard.type(' Soon.')
    page.wait_for_timeout(100)
    saved = page.evaluate('window.saves.at(-1) || ""')
    check('an edit in Source saves', page.evaluate('window.saves.length') > saves_before and 'Write it up. Soon.' in saved)
    page.keyboard.press('Meta+Alt+KeyU')
    page.wait_for_timeout(200)
    check('Command+Option+U goes back to rendered', not source_on(page))
    check('the shortcut shows the rail', page.locator('.cm-md-rail-shown').count() == 1)
    page.keyboard.press('Meta+z')
    page.wait_for_timeout(100)
    check('undo after switching takes back the Source edit', 'Soon.' not in page.evaluate('window.marker.flushEdits()'))

    # The caret's line stays put on screen both ways, far down a long document.
    page.evaluate("(() => { const s = document.querySelector('.cm-scroller'); s.scrollTop = s.scrollHeight * 0.45; })()")
    page.wait_for_timeout(250)
    page.mouse.click(500, 430)
    page.wait_for_timeout(150)
    before = caret_top(page)
    page.keyboard.press('Meta+Alt+KeyU')
    page.wait_for_timeout(250)
    after = caret_top(page)
    check('caret line held entering Source', abs(after - before) <= 3, f'{before} -> {after}')
    shot(page, '3-source-mid-document')
    page.keyboard.press('Meta+Alt+KeyU')
    page.wait_for_timeout(250)
    back = caret_top(page)
    check('caret line held leaving Source', abs(back - before) <= 3, f'{before} -> {back}')

    # Command+Option+M on a selection in Source: back to rendered with the comment composer open.
    page.keyboard.press('Meta+Alt+KeyU')
    page.wait_for_timeout(150)
    to_end(page)
    page.locator('.cm-line', has_text='Write it up.').dblclick()
    page.keyboard.press('Meta+Alt+KeyM')
    page.wait_for_timeout(300)
    check('commenting from Source returns to rendered with a draft',
          not source_on(page) and page.locator('.cm-md-comment-draft').count() >= 1)
    page.keyboard.press('Escape')
    page.wait_for_timeout(100)

    # The changes view from Source opens in its own Source layout and returns to Source view.
    page.keyboard.press('Meta+Alt+KeyU')
    page.wait_for_timeout(150)
    reveal_rail(page)
    page.locator('.cm-md-rail-btn[data-id="changes"]').click()
    page.wait_for_selector('.cm-md-chg-bar')
    page.wait_for_timeout(400)
    shot(page, '4-changes-from-source')
    src_switch = page.locator('.cm-md-chg-bar .cm-md-chg-ib[title="Source"]')
    check('changes view opens with its Source switch on', src_switch.count() == 1 and src_switch.get_attribute('aria-pressed') == 'true')
    check('the editor itself is rendered under the changes view', not source_on(page))
    page.keyboard.press('Meta+Alt+KeyU')
    page.wait_for_timeout(200)
    check('the shortcut flips the changes view\'s Source switch', src_switch.get_attribute('aria-pressed') == 'false')
    page.locator('.cm-md-chg-done').click()
    page.wait_for_timeout(250)
    check('Done returns to Source view', source_on(page))

    # A narrow window keeps the gap too.
    load(page, 700)
    page.keyboard.press('Meta+Alt+KeyU')
    page.wait_for_timeout(200)
    clear = page.evaluate('''() => {
      const ed = document.querySelector('.cm-editor').getBoundingClientRect();
      return document.querySelector('.cm-line').getBoundingClientRect().left - ed.left;
    }''')
    check('narrow window: Source text clears the rail', source_on(page) and clear >= 70, clear)
    shot(page, '5-source-narrow')
    browser.close()

check('no page errors', not errors)
(OUT / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, indent=2) + '\n')
raise SystemExit(0 if all(ok for _, ok in checks) else 1)
