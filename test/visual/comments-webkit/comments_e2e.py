"""Real-WebKit check of Marker comments against the Marker.app bundle trio.

Build first (`node esbuild.js`), then from the repo root:
  python3 test/visual/comments-webkit/comments_e2e.py <out dir for screenshots>
It copies macos/index.html, src/webview/styles.css and dist/macos/editor.js
into a temp dir (as Marker.app loads them), drives selection, Cmd+Alt+M,
replies, resolve and Undo, the narrow popover and an agent's reply from disk,
prints PASS/FAIL per check and exits nonzero on any failure or page error.
"""
import pathlib
import shutil
import sys
import tempfile

from playwright.sync_api import sync_playwright

REPO = pathlib.Path(__file__).resolve().parents[3]
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='marker-comments-e2e-'))
for src in ('macos/index.html', 'src/webview/styles.css', 'dist/macos/editor.js'):
    shutil.copy(REPO / src, ROOT)
OUT = pathlib.Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
DOC = (pathlib.Path(__file__).with_name('fixture.md')).read_text()
errors: list[str] = []
checks: list[tuple[str, bool]] = []


def check(name: str, ok: bool) -> None:
    checks.append((name, ok))
    print(('PASS ' if ok else 'FAIL ') + name)


def text_rects(page, phrase):
    return page.evaluate(
        """(phrase) => {
          const root = document.querySelector('.cm-content');
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let n; while ((n = walker.nextNode())) {
            const i = n.data.indexOf(phrase);
            if (i >= 0) {
              const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + phrase.length);
              const rects = [...r.getClientRects()];
              const a = rects[0], b = rects[rects.length - 1];
              return { x1: a.left + 1, y1: a.top + a.height / 2, x2: b.right - 1, y2: b.top + b.height / 2 };
            }
          }
          return null;
        }""",
        phrase,
    )


def select(page, phrase):
    r = text_rects(page, phrase)
    assert r, phrase
    page.mouse.move(r['x1'], r['y1'])
    page.mouse.down()
    page.mouse.move((r['x1'] + r['x2']) / 2, r['y2'], steps=4)
    page.mouse.move(r['x2'], r['y2'], steps=4)
    page.mouse.up()
    page.wait_for_timeout(250)


def click_text(page, phrase, offset=3):
    r = text_rects(page, phrase)
    assert r, phrase
    page.mouse.click(r['x1'] + offset, r['y1'])
    page.wait_for_timeout(300)


def doc(page) -> str:
    return page.evaluate('window.marker.flushEdits()')


def shot(page, name, clip=None):
    page.wait_for_timeout(450)
    page.screenshot(path=str(OUT / f'{name}.png'), clip=clip)


def load(page, width, height=860, content=DOC):
    page.set_viewport_size({'width': width, 'height': height})
    page.goto((ROOT / 'index.html').as_uri())
    page.wait_for_function('!!(window.marker && window.marker.loadFile)')
    page.evaluate('(c) => window.marker.loadFile(c, "")', content)
    page.wait_for_timeout(700)


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(device_scale_factor=2)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: errors.append(f'console: {m.text}') if m.type == 'error' else None)

    # --- wide window: margin cards ---
    load(page, 1320)
    check('markers are hidden', '<!--c1-->' not in page.inner_text('.cm-content'))
    check('comment block is hidden', 'Comments (Marker)' not in page.inner_text('.cm-content'))
    check('three open cards, resolved hidden', page.locator('.cm-md-comment-card').count() == 3)
    check('pill shows 3', page.inner_text('.cm-md-comments-pill').strip() == '3')
    shot(page, '01_wide_initial')

    click_text(page, 'response rate held')
    on = page.locator('.cm-md-comment-card-on')
    check('caret in commented text opens its card', on.count() == 1 and on.get_attribute('data-id') == 'c1')
    check('open card shows the reply', 'Weighted by household' in on.inner_text())
    shot(page, '02_wide_active')

    # typing inside commented text keeps it inside
    page.keyboard.type('X')
    check('typing in commented text edits the document', 'response rXate' in doc(page) or 'responsXe' in doc(page) or 'X' in doc(page).split('<!--/c1-->')[0].split('<!--c1-->')[1])
    page.keyboard.press('Backspace')
    check('backspace restores', doc(page) == DOC)

    # select and comment
    select(page, 'tablet sync failed twice')
    check('no comment button appears for a selection', page.locator('.cm-md-comment-add').count() == 0)
    shot(page, '03_wide_selection')
    page.keyboard.press('Meta+Alt+KeyM')
    page.wait_for_timeout(300)
    check('composer opens focused', page.evaluate("document.activeElement && document.activeElement.dataset.role") == 'draft')
    page.keyboard.type('Which tablets? If it is the same two, swap them before endline.')
    shot(page, '04_wide_composing')
    page.keyboard.press('Meta+Enter')
    page.wait_for_timeout(300)
    d = doc(page)
    check('new comment written with markers', '<!--c5-->tablet sync failed twice<!--/c5-->' in d)
    check('new thread in the block', 'c5 on "tablet sync failed twice"\n  Duncan ' in d and 'swap them before endline.\n-->' in d)
    shot(page, '05_wide_posted')

    # reply to Claude's question
    page.locator('.cm-md-comment-card[data-id="c3"]').click()
    page.wait_for_timeout(300)
    page.locator('.cm-md-comment-card[data-id="c3"] textarea[data-role="reply"]').click()
    page.keyboard.type('Keep it in, footnote the rate without it.')
    shot(page, '06_wide_replying')
    page.keyboard.press('Meta+Enter')
    page.wait_for_timeout(300)
    check('reply written under c3', 'Claude 2026-10-31 10:40: Should Ward 4' in doc(page) and ': Keep it in, footnote the rate without it.' in doc(page))

    # resolve c2, then undo from the toast
    page.locator('.cm-md-comment-card[data-id="c2"]').click()
    page.wait_for_timeout(250)
    page.locator('.cm-md-comment-card[data-id="c2"] [data-act="resolve"]').click()
    page.wait_for_timeout(300)
    check('resolve marks the thread resolved', 'c2 on "weekly rather than at the endline" (resolved)' in doc(page))
    check('toast offers undo', page.locator('.cm-md-comments-toast-shown').count() == 1)
    shot(page, '07_wide_resolved_toast')
    page.locator('.cm-md-comments-toast button').click()
    page.wait_for_timeout(300)
    check('undo reopens it', 'c2 on "weekly rather than at the endline"\n' in doc(page))

    # show resolved from the pill
    page.locator('.cm-md-comments-pill').click()
    page.wait_for_timeout(200)
    shot(page, '08_pill_menu')
    page.locator('.cm-md-comments-menu button').first.click()
    page.wait_for_timeout(400)
    check('resolved thread appears', page.locator('.cm-md-comment-card[data-id="c4"]').count() == 1)
    page.locator('.cm-md-comment-card[data-id="c4"]').scroll_into_view_if_needed()
    page.locator('.cm-md-comment-card[data-id="c4"]').click()
    shot(page, '09_show_resolved')

    # delete a thread through the menu, then undo
    before = doc(page)
    page.locator('.cm-md-comment-card[data-id="c5"]').scroll_into_view_if_needed()
    page.locator('.cm-md-comment-card[data-id="c5"]').click()
    page.wait_for_timeout(250)
    page.locator('.cm-md-comment-card[data-id="c5"] [data-act="more"]').first.click()
    page.wait_for_timeout(200)
    shot(page, '10_more_menu')
    page.locator('.cm-md-comments-menu button', has_text='Delete thread').click()
    page.wait_for_timeout(300)
    check('delete removes markers and thread', '<!--c5-->' not in doc(page) and 'c5 on' not in doc(page))
    page.locator('.cm-md-comments-toast button').click()
    page.wait_for_timeout(300)
    check('undo restores the thread', doc(page) == before)

    # keyboard: next comment, escape
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+Alt+ArrowDown')
    page.wait_for_timeout(400)
    check('⌘⌥↓ opens a thread', page.locator('.cm-md-comment-card-on').count() == 1)

    # select-all + delete keeps comments' markers and the block
    page.locator('.cm-content').click()
    page.keyboard.press('Meta+a')
    page.keyboard.press('Backspace')
    page.wait_for_timeout(300)
    d = doc(page)
    check('select-all delete keeps the comment block', '<!-- Comments (Marker)' in d and d.count('<!--c') >= 4)
    page.keyboard.press('Meta+z')
    page.wait_for_timeout(300)

    # caret never lands past the hidden block
    page.keyboard.press('Meta+ArrowDown')
    page.keyboard.type('Z')
    d = doc(page)
    check('typing at the end goes before the block', 'appendix.Z' in d and d.rstrip().endswith('-->'))
    page.keyboard.press('Backspace')

    # --- narrow window: marks and popover ---
    load(page, 760)
    check('narrow shows marks, not cards', page.locator('.cm-md-comment-mark').count() == 3 and page.locator('.cm-md-comment-card').count() == 0)
    shot(page, '11_narrow_marks')
    page.locator('.cm-md-comment-mark[data-id="c1"]').click()
    page.wait_for_timeout(400)
    check('mark opens a popover card', page.locator('.cm-md-comment-card-pop').count() == 1)
    shot(page, '12_narrow_popover')
    select(page, 'printed map per team')
    page.keyboard.press('Meta+Alt+KeyM')
    page.wait_for_timeout(300)
    page.keyboard.type('Laminated?')
    shot(page, '13_narrow_composer')
    page.keyboard.press('Meta+Enter')
    page.wait_for_timeout(300)
    check('narrow comment written', '<!--c5-->printed map per team<!--/c5-->' in doc(page))

    # --- external update: an agent replies ---
    load(page, 1320)
    agent = DOC.replace(
        '  Duncan 2026-10-31 11:09: Credit Sam for this in the write-up; it was their suggestion.',
        '  Duncan 2026-10-31 11:09: Credit Sam for this in the write-up; it was their suggestion.\n  Claude 2026-10-31 12:01: Added to the acknowledgements.')
    page.evaluate('(c) => window.marker.updateFromDisk(c)', agent)
    page.wait_for_timeout(500)
    check('agent reply shows as new on its card', page.locator('.cm-md-comment-card[data-id="c2"].cm-md-comment-card-new').count() == 1)
    check('a reply alone makes no change mark', page.locator('.cm-md-mark').count() == 0)
    shot(page, '14_agent_reply')

    # --- a document without comments is untouched ---
    plain = '# Plain\n\nNo comments here.\n'
    load(page, 1320, content=plain)
    check('no pill or margin without comments', not page.locator('.cm-md-comments-pill').is_visible() and page.locator('.cm-md-comment-card').count() == 0)
    select(page, 'comments here')
    shot(page, '15_first_comment_button')
    page.keyboard.press('Meta+Alt+KeyM')
    page.wait_for_timeout(300)
    page.keyboard.type('First!')
    page.keyboard.press('Meta+Enter')
    page.wait_for_timeout(300)
    check('first comment creates the block', doc(page) == '# Plain\n\nNo <!--c1-->comments here<!--/c1-->.\n\n<!-- Comments (Marker)\nc1 on "comments here"\n  Duncan ' + doc(page).split('  Duncan ')[1])
    shot(page, '16_first_comment')

    browser.close()

print('\nerrors:', errors or 'none')
failed = [n for n, ok in checks if not ok]
print(f'{len(checks) - len(failed)}/{len(checks)} checks passed')
sys.exit(1 if failed or errors else 0)
