"""Real-WebKit check of the changes view (stamp, history, inline / side by side /
in the editor / Source, filter, hover bar and Revert, a long document).

From the repo root:
  python3 test/visual/changes-webkit/changes_webkit.py <out dir for screenshots>
It bundles harness.ts (Marker's editor + changes() over a fake history host and
a stand-in rail) with esbuild into a temp dir with styles.css and index.html,
drives it in Playwright WebKit, prints PASS/FAIL per check and saves
screenshots. Exits nonzero on any failure or page error.
"""
import pathlib
import shutil
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parents[2]
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='marker-changes-webkit-'))
OUT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / 'shots')
OUT.mkdir(parents=True, exist_ok=True)

BUILD = """
const esbuild = require('esbuild');
const v = require('./node_modules/mathjax-full/package.json').version;
esbuild.build({ entryPoints: ['test/visual/changes-webkit/harness.ts'], bundle: true, format: 'iife',
  platform: 'browser', target: 'es2022', outfile: process.argv[1],
  define: { PACKAGE_VERSION: JSON.stringify(v) }, logLevel: 'error' }).catch(() => process.exit(1));
"""
subprocess.run(['node', '-e', BUILD, str(ROOT / 'harness.js')], cwd=REPO, check=True)
shutil.copy(REPO / 'src/webview/styles.css', ROOT)
shutil.copy(HERE / 'index.html', ROOT)

errors: list[str] = []
checks: list[tuple[str, bool]] = []


def check(name: str, ok: bool) -> None:
    checks.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name)


def shot(page, name: str) -> None:
    page.wait_for_timeout(250)
    page.screenshot(path=str(OUT / f'{name}.png'))


HOVER_CLEAR = """() => {
  const bar = document.querySelector('.cm-md-chg-cbar-shown');
  if (!bar) return null;
  const b = bar.getBoundingClientRect();
  const idx = bar.dataset.chg;
  const scope = document.querySelector('.cm-md-chg-overlay') || document.querySelector('#editor .cm-scroller');
  const hit = r => r.width > 0 && r.height > 0 && r.left < b.right && r.right > b.left && r.top < b.bottom && r.bottom > b.top;
  const changes = [...scope.querySelectorAll('[data-chg]')].filter(e => e.dataset.chg !== idx)
    .flatMap(e => [...e.getClientRects()]).filter(hit).length;
  let text = 0;
  for (const el of scope.querySelectorAll('.cm-content > *')) {
    if (!el.classList.contains('cm-line')) { if (hit(el.getBoundingClientRect())) text++; continue; }
    const r = document.createRange(); r.selectNodeContents(el);
    text += [...r.getClientRects()].filter(hit).length;
  }
  return { changes, text };
}"""


def open_view(page) -> None:
    page.click('.fr-btn[data-id="changes"]')
    page.wait_for_selector('.cm-md-chg-bar .cm-md-chg-navn', timeout=5000)
    page.wait_for_timeout(200)


def load(page, kind='fieldwork', width=1280, height=820) -> None:
    page.set_viewport_size({'width': width, 'height': height})
    page.evaluate(f"window.harness.load('{kind}')")
    page.wait_for_timeout(300)


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(viewport={'width': 1280, 'height': 820}, device_scale_factor=2)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    page.goto((ROOT / 'index.html').as_uri())
    page.wait_for_function('!!(window.harness && window.harness.load)')
    load(page)

    # The stamp's dot: the file differs from the last stamp.
    page.wait_for_timeout(600)
    check('stamp shows the unstamped dot', page.locator('.fr-btn[data-id="stamp"] .fr-dot').count() == 1)

    # Inline (default) since the last stamp.
    open_view(page)
    bar = page.inner_text('.cm-md-chg-bar')
    check('bar says since the stamp', 'Since' in bar and 'Stamp' in bar)
    check('bar counts 11 changes (as the mockup)', '11 changes' in bar)
    check('the rewritten clause is one change', page.locator('.cm-content del.cm-md-chg-del', has_text='; both times the backup ran overnight').count() == 1)
    check('filter chips: outside edit and you', 'Outside edit' in bar and 'You' in bar)
    check('history panel open with Now and the stamp', page.locator('.cm-md-chg-tr').count() == 5)
    check('inline: deletions struck, insertions green', page.locator('.cm-content del.cm-md-chg-del').count() >= 5 and page.locator('.cm-content .cm-md-chg-ins').count() >= 5)
    check('faces in the margin', page.locator('.cm-md-chg-gav').count() >= 5)
    check('comment reply (hidden block) is not shown inline', 'Unweighted' not in page.inner_text('.cm-content'))
    shot(page, '01_inline')

    # Hover bar on a change, Revert, Undo.
    target = page.locator('.cm-content .cm-md-chg-ins', has_text='season').first
    target.hover()
    page.wait_for_selector('.cm-md-chg-cbar-shown', timeout=2000)
    check('hover bar names the outside edit', 'Outside edit' in page.inner_text('.cm-md-chg-cbar'))
    clear = page.evaluate(HOVER_CLEAR)
    check(f'hover bar covers no other change and no text ({clear})', clear == {'changes': 0, 'text': 0})
    shot(page, '02_hover')
    page.click('.cm-md-chg-cbar .cm-md-chg-rv')
    page.wait_for_timeout(500)
    doc = page.evaluate('window.harness.doc()')
    check('revert puts the old word back', 'dry seasn.' in doc)
    check('revert toast offers Undo', 'Undo' in page.inner_text('.fr-toast'))
    check('one change fewer after revert', '10 changes' in page.inner_text('.cm-md-chg-bar'))
    page.click('.fr-toast button')
    page.wait_for_timeout(500)
    check('Undo brings the change back', 'dry season.' in page.evaluate('window.harness.doc()'))

    # Filter by who.
    page.click('.cm-md-chg-chip:has-text("You")')
    page.wait_for_timeout(300)
    check('filter You: 2 changes', '2 changes' in page.inner_text('.cm-md-chg-bar'))
    check('filter hides outside changes', page.locator('.cm-content .cm-md-chg-ins', has_text='season').count() == 0)
    shot(page, '03_filter_you')
    page.click('.cm-md-chg-chip:has-text("All")')

    # Step with the keyboard.
    page.keyboard.press('ArrowDown')
    page.keyboard.press('ArrowDown')
    page.wait_for_timeout(300)
    check('arrow keys step: 2 of 11', '2 of 11' in page.inner_text('.cm-md-chg-bar'))

    # Source.
    page.click('.cm-md-chg-toggles button[title="Source"]')
    page.wait_for_selector('.cm-md-chg-overlay .cm-md-chg-source', timeout=3000)
    page.wait_for_timeout(300)
    src = page.inner_text('.cm-md-chg-overlay')
    check('source shows raw markdown', '## What worked' in src and '<!--c1-->' in src)
    check('source counts the hidden comment reply', '12 changes' in page.inner_text('.cm-md-chg-bar'))
    check('source explains the extra change', 'comment markers' in (page.get_attribute('.cm-md-chg-chip', 'title') or ''))
    page.locator('.cm-md-chg-overlay .cm-md-chg-ins', has_text='covered').first.hover()
    page.wait_for_selector('.cm-md-chg-cbar-shown', timeout=2000)
    page.wait_for_timeout(200)
    clear = page.evaluate(HOVER_CLEAR)
    check(f'source: hover bar covers no other change ({clear})', clear is not None and clear['changes'] == 0)
    shot(page, '04_source')
    page.mouse.move(5, 700)
    page.wait_for_timeout(300)
    page.click('.cm-md-chg-toggles button[title="Source"]')

    # Side by side.
    page.click('.cm-md-chg-toggles button[title="Side by side"]')
    page.wait_for_selector('.cm-md-chg-overlay-side .cm-md-chg-pane-left .cm-content', timeout=3000)
    page.wait_for_timeout(700)
    check('side by side: hatched placeholder for the new item', page.locator('.cm-md-chg-pane-left .cm-md-chg-spacer-hatch').count() >= 1)
    check('side by side: rows and revert buttons', page.locator('.cm-md-chg-rowrevert').count() >= 5)
    level = page.evaluate("""() => {
      const find = (side, text) => [...document.querySelectorAll(`.cm-md-chg-pane-${side} .cm-line`)].find(l => l.textContent.includes(text));
      const l = find('left', 'Sampling'), r = find('right', 'Sampling');
      return l && r ? Math.abs(l.getBoundingClientRect().top - r.getBoundingClientRect().top) : 999;
    }""")
    check(f'side by side: blocks level on both sides ({level:.1f}px)', level < 2)
    h1 = page.evaluate("document.querySelector('.cm-md-chg-pane-left .cm-md-h1').getBoundingClientRect().height")
    check(f'side by side: the title fits on one line ({h1:.0f}px)', h1 < 55)
    shot(page, '05_side')
    page.evaluate("document.querySelector('.cm-md-chg-side-scroll').scrollTop = 330")
    page.mouse.move(980, 420)
    page.wait_for_timeout(300)
    shot(page, '05b_side_scrolled')

    # In the editor.
    page.click('.cm-md-chg-toggles button[title="In the editor"]')
    page.wait_for_timeout(500)
    check('in the editor: gutter bars', page.locator('.cm-md-chg-gbar').count() >= 5)
    colours = page.evaluate("[...document.querySelectorAll('.cm-md-chg-soft, .cm-md-chg-gbar-add, .cm-md-chg-gbar-mod')].map(e => getComputedStyle(e).backgroundColor)")
    check('in the editor: one green scheme (no blue)', colours and all('46, 160, 67' in c or '45, 164, 78' in c for c in colours))
    check('in the editor: editable', page.evaluate("document.querySelector('#editor .cm-content').contentEditable") == 'true')
    shot(page, '06_editor')
    page.locator('.cm-content .cm-md-chg-soft', has_text='season').first.hover()
    page.wait_for_timeout(300)
    check('in the editor: hover says what it was', 'was' in page.inner_text('.cm-md-chg-cbar'))
    shot(page, '07_editor_hover')
    page.click('.cm-md-chg-toggles button[title="Inline"]')

    # An older range: from the first draft to the stamp.
    page.click('.cm-md-chg-tr[data-version="git:3d7a110cccc"]')
    page.wait_for_timeout(400)
    page.click('.cm-md-chg-tr[data-version="git:a41c2e9aaaa"]', modifiers=['Meta'])
    page.wait_for_selector('.cm-md-chg-overlay-single', timeout=3000)
    page.wait_for_timeout(500)
    bar = page.inner_text('.cm-md-chg-bar')
    check('older range: bar names both ends', ' to ' in bar)
    weekly = page.locator('.cm-md-chg-overlay .cm-md-chg-ins', has_text='weekly rather than')
    check('older range: highlights sit on the changed words', weekly.count() == 1 and weekly.first.inner_text().strip() == 'weekly rather than')
    weekly.first.hover()
    page.wait_for_selector('.cm-md-chg-cbar-shown', timeout=2000)
    check('older range: revert disabled', page.locator('.cm-md-chg-cbar .cm-md-chg-rv[disabled]').count() == 1)
    shot(page, '08_older_range')
    page.click('.cm-md-chg-tr[data-version="now"]')
    page.wait_for_timeout(400)

    # From the first draft to now: Claude, outside edit and you.
    page.click('.cm-md-chg-tr[data-version="git:3d7a110cccc"]')
    page.wait_for_timeout(500)
    bar = page.inner_text('.cm-md-chg-bar')
    check('since the first draft: Claude chip', 'Claude' in bar)
    shot(page, '09_since_first_draft')

    # Done leaves the view and gives the editor back.
    page.click('.cm-md-chg-done')
    page.wait_for_timeout(300)
    check('Done removes the bar', page.locator('.cm-md-chg-bar').count() == 0 or not page.locator('.cm-md-chg-bar').is_visible())
    check('Done makes the editor editable again', page.evaluate("document.querySelector('#editor .cm-content').contentEditable") == 'true')

    # Stamp.
    page.click('.fr-btn[data-id="stamp"]')
    page.wait_for_timeout(500)
    check('stamp toast shows the short sha', 'Stamped f00dfee' in page.inner_text('.fr-toast'))
    shot(page, '10_stamped')

    # Not in git.
    load(page, 'nogit')
    page.wait_for_timeout(500)
    check('not in git: stamp disabled', page.locator('.fr-btn[data-id="stamp"].fr-off').count() == 1)
    open_view(page)
    check('not in git: since Opened', 'Opened' in page.inner_text('.cm-md-chg-bar'))
    check('not in git: note in the panel', 'Not in a git repository' in page.inner_text('.fr-panel'))
    shot(page, '11_not_in_git')

    # A long document.
    load(page, 'long')
    open_view(page)
    page.wait_for_timeout(400)
    bar = page.inner_text('.cm-md-chg-bar')
    check('long document compares', 'changes' in bar)
    shot(page, '12_long')
    page.evaluate("document.querySelector('#editor .cm-scroller').scrollTop = 6000")
    page.wait_for_timeout(400)
    shot(page, '13_long_scrolled')
    page.click('.cm-md-chg-toggles button[title="Side by side"]')
    page.wait_for_timeout(900)
    page.evaluate("document.querySelector('.cm-md-chg-side-scroll').scrollTop = 5000")
    page.wait_for_timeout(900)
    raw = page.evaluate("[...document.querySelectorAll('.cm-md-chg-pane-right .cm-line')].filter(l => l.getBoundingClientRect().top > 0 && l.getBoundingClientRect().top < 800 && l.textContent.startsWith('## ')).length")
    check('long side by side: far down still rendered (no raw ##)', raw == 0)
    level = page.evaluate("""() => {
      const lines = side => [...document.querySelectorAll(`.cm-md-chg-pane-${side} .cm-line`)].filter(l => l.textContent.includes('Site 36'));
      const l = lines('left')[0], r = lines('right')[0];
      return l && r ? Math.abs(l.getBoundingClientRect().top - r.getBoundingClientRect().top) : 999;
    }""")
    check(f'long side by side: level far down ({level:.1f}px)', level < 2)
    shot(page, '14_long_side_scrolled')

    # Narrow window.
    load(page, "fieldwork", width=760, height=760)
    open_view(page)
    check('narrow: the history waits for Since', page.locator('.fr-panel:not([hidden])').count() == 0)
    done = page.locator('.cm-md-chg-done').bounding_box()
    check('narrow: Done fits in the bar', done is not None and done['x'] + done['width'] <= 760)
    shot(page, '15_narrow')
    page.click('.cm-md-chg-since')
    page.wait_for_timeout(300)
    check('narrow: Since opens the history', page.locator('.fr-panel:not([hidden])').count() == 1)
    since = page.locator('.cm-md-chg-since-text').bounding_box()
    check(f'narrow with the panel: "Since" and the base still show ({since and round(since["width"])}px)', since is not None and since['width'] >= 80 and page.inner_text('.cm-md-chg-since-text').startswith('Since'))
    done = page.locator('.cm-md-chg-done').bounding_box()
    check('narrow with the panel: Done still fits', done is not None and done['x'] + done['width'] <= 760)
    shot(page, '16_narrow_history')

    browser.close()

for e in errors:
    print('PAGE ERROR', e)
failed = [n for n, ok in checks if not ok]
print(f'{len(checks) - len(failed)}/{len(checks)} passed; screenshots in {OUT}')
sys.exit(1 if failed or errors else 0)
