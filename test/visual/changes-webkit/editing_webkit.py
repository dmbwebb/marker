"""Real mouse/keyboard regression for comment selection and editable inline diffs.

Run with OUTPUT_DIR [REPO_ROOT]; the optional root runs identical checks on a baseline.
"""
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile

from playwright.sync_api import sync_playwright

REPO = pathlib.Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else pathlib.Path(__file__).resolve().parents[3]
OUT = pathlib.Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='marker-edit-diff-'))
subprocess.run(['node', '-e', """
require('esbuild').buildSync({entryPoints:['test/visual/changes-webkit/harness.ts'],
bundle:true,format:'iife',platform:'browser',target:'es2022',outfile:process.argv[1],
define:{PACKAGE_VERSION:JSON.stringify(require('mathjax-full/package.json').version)}});
""", str(ROOT / 'harness.js')], cwd=REPO, check=True)
shutil.copy(REPO / 'src/webview/styles.css', ROOT)
shutil.copy(REPO / 'test/visual/changes-webkit/index.html', ROOT)
checks = []


def check(name, ok):
    checks.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name, flush=True)


def select_word(page, selector):
    point = page.locator(selector).first.evaluate(r"""el => {
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
      let node; while ((node=walker.nextNode()) && !node.textContent.trim()) {}
      const word=node.textContent.match(/\S+/);
      const range=document.createRange(); range.setStart(node,word.index);
      range.setEnd(node,word.index+word[0].length);
      const r=range.getClientRects()[0]; return {x:r.x+r.width/2,y:r.y+r.height/2};
    }""")
    page.mouse.click(point['x'], point['y'], click_count=2)
    return page.evaluate('getSelection().toString()')


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(viewport={'width': 1500, 'height': 950})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto((ROOT / 'index.html').as_uri())
    page.wait_for_function('!!window.harness')
    page.evaluate('harness.load()')
    page.wait_for_timeout(500)
    # Open a thread before selecting its written text. Selection must survive
    # mouseup/click and must not change the underlying document.
    page.locator('.cm-md-comment-card .cm-md-comment-author').first.click()
    page.wait_for_timeout(450)
    before = page.evaluate('harness.doc()')
    word = select_word(page, '.cm-md-comment-card-on .cm-md-comment-text')
    check('written comment accepts real double-click selection', bool(word.strip()))
    check('comment selection leaves the document intact', page.evaluate('harness.doc()') == before)
    page.screenshot(path=str(OUT / 'comment-selection.png'))

    page.click('.fr-btn[data-id="changes"]')
    page.wait_for_selector('.cm-md-chg-ins')
    page.wait_for_timeout(300)
    baseline = page.evaluate('harness.ctrl().comparison.a')
    # Native selection on a removed widget must stay on the removed words,
    # rather than silently copying the neighbouring current document text.
    removed = page.locator('del.cm-md-chg-del').filter(has_text='seasn').first
    removed.dblclick()
    deleted_selection = page.evaluate('getSelection().toString()')
    check('removed word accepts real double-click selection', deleted_selection == 'seasn')
    page.screenshot(path=str(OUT / 'deleted-selection.png'))
    copied = page.evaluate("""() => {
      const data = new DataTransfer();
      const event = new ClipboardEvent('copy', {bubbles:true,cancelable:true,clipboardData:data});
      document.activeElement.dispatchEvent(event);
      return {handled:event.defaultPrevented, text:data.getData('text/plain'), native:getSelection().toString()};
    }""")
    check('copy keeps removed words (not neighbouring current text)',
          copied['text'] == 'seasn' if copied['handled'] else copied['native'] == 'seasn')
    page.keyboard.type('notSaved')
    check('typing on removed history cannot change current text', page.evaluate('harness.doc()') == before)

    added = page.locator('.cm-content .cm-md-chg-ins').filter(has_text='season').first
    added.dblclick()
    check('added word accepts selection', page.evaluate('getSelection().toString()') == 'season')
    before_scroll = page.evaluate('harness.ctrl().view.scrollDOM.scrollTop')
    page.keyboard.type('winter')
    page.wait_for_timeout(650)
    check('typing edits current text with inline diffs still open', 'dry winter.' in page.evaluate('harness.doc()'))
    check('typing preserves the chosen historical baseline', page.evaluate('harness.ctrl().comparison.a') == baseline)
    after_scroll = page.evaluate('harness.ctrl().view.scrollDOM.scrollTop')
    check(f'inline typing keeps reading position ({before_scroll} to {after_scroll})', abs(before_scroll - after_scroll) < 2)
    check('typing refreshes green inserted words', page.locator('.cm-md-chg-ins').filter(has_text='winter').count() == 1)
    check('deleted words remain visible after editing', page.locator('del.cm-md-chg-del').filter(has_text='seasn').count() == 1)
    check('comment metadata survives editing', '<!-- Comments (Marker)' in page.evaluate('harness.doc()'))
    page.screenshot(path=str(OUT / 'editing-inline.png'))
    page.keyboard.press('Meta+z')
    page.wait_for_timeout(450)
    check('undo returns the original current document', page.evaluate('harness.doc()') == before)
    # Paste removed words into the current document, never into history.
    added = page.locator('.cm-content .cm-md-chg-ins').filter(has_text='season').first
    added.dblclick()
    page.evaluate("""() => {
      const data=new DataTransfer(); data.setData('text/plain','seasn');
      document.activeElement.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
    }""")
    page.wait_for_timeout(450)
    check('pasting removed text edits only current document', 'dry seasn.' in page.evaluate('harness.doc()') and page.evaluate('harness.ctrl().comparison.a') == baseline)
    page.click('button[title="Side by side"]')
    page.wait_for_timeout(450)
    old = page.evaluate('harness.doc()')
    page.locator('.cm-md-chg-pane-left .cm-content').click()
    page.keyboard.type('MUST NOT SAVE')
    check('historical pane stays read-only', page.evaluate('harness.doc()') == old)

    # A whole deleted paragraph uses a different widget from a deleted word.
    page.evaluate("harness.load(); harness.external(harness.doc().replace(/The pilot[^\\n]+\\n/, ''))")
    page.wait_for_timeout(350)
    page.click('.fr-btn[data-id="changes"]')
    page.wait_for_selector('.cm-md-chg-delblock-body')
    page.locator('.cm-md-chg-delblock-body').first.dblclick()
    check('whole deleted blocks accept native text selection', bool(page.evaluate('getSelection().toString()').strip()))

    # Exercise the real rail's separate comment list (not only margin cards).
    if (REPO / 'test/visual/changes-webkit/harness.ts').read_text().find('realRail') >= 0:
        page.evaluate('harness.load("fieldwork", true)')
        page.wait_for_timeout(350)
        page.locator('.cm-md-rail [data-id="comments"]').click()
        check('comments panel text accepts native selection', bool(select_word(page, '.cm-md-cpanel-text').strip()))
        check('comments panel quote accepts native selection', bool(select_word(page, '.cm-md-cpanel-quote').strip()))
        page.locator('.cm-md-rail-panel').screenshot(path=str(OUT / 'panel-selection.png'))
    check('no page errors', not errors)
    browser.close()

print(json.dumps({'checks': checks, 'errors': errors}, indent=2))
print(f'{sum(ok for _, ok in checks)}/{len(checks)} passed', flush=True)
sys.exit(0 if all(ok for _, ok in checks) and not errors else 1)
