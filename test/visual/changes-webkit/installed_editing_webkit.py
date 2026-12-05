"""Run selection/edit/copy/paste checks on an exact Marker.app Resources bundle.

Usage: python installed_editing_webkit.py OUTPUT_DIR RESOURCES_DIR
The native history and save bridges use in-memory fixtures; no user file is touched.
"""
import json
import pathlib
import shutil
import sys
import tempfile

from playwright.sync_api import sync_playwright

OUT = pathlib.Path(sys.argv[1])
RESOURCES = pathlib.Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)
ROOT = pathlib.Path(tempfile.mkdtemp(prefix='marker-installed-edit-'))
for name in ('index.html', 'editor.js', 'styles.css'):
    shutil.copy(RESOURCES / name, ROOT / name)
if (RESOURCES / 'fonts').is_dir():
    shutil.copytree(RESOURCES / 'fonts', ROOT / 'fonts')

COMMENTS = '\n\n<!-- Comments (Marker)\nc1 on "rate"\n  Duncan 2026-11-01 12:00: Check the household weights before sharing.\n-->\n'
CURRENT = '# Notes\n\nThe dry season is ending.\n\nThe <!--c1-->rate<!--/c1--> held steady.\n\n## Results\n\nThe same result remains.\n' + COMMENTS
OLD = CURRENT.replace('season', 'seasn').replace('## Results', 'A paragraph removed entirely.\n\n## Results')
checks = []


def check(name, ok):
    checks.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name, flush=True)


def select(page, selector):
    point = page.locator(selector).first.evaluate(r"""el => {
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
      let node; while ((node=walker.nextNode()) && !node.textContent.trim()) {}
      const word=node.textContent.match(/\S+/);
      const r=document.createRange(); r.setStart(node,word.index); r.setEnd(node,word.index+word[0].length);
      const box=r.getClientRects()[0]; return {x:box.x+box.width/4,y:box.y+box.height/2};
    }""")
    page.mouse.click(point['x'], point['y'], click_count=2)
    return page.evaluate('getSelection().toString()')


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(viewport={'width': 1500, 'height': 950})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.add_init_script("""window.saved=[];window.historyRequests=[];
      window.webkit={messageHandlers:{editor:{postMessage:m=>{if(m.type==='save')saved.push(m.content)}},
      history:{postMessage:async m=>{historyRequests.push(m);if(m.op==='status')return {git:'tracked'};
        if(m.op==='list')return [{id:'git:stamp',kind:'stamp',title:'Marker stamp: notes',author:'you',time:1793448000000,sha:'fixture'}];
        if(m.op==='text')return window.oldText;return {ok:false,error:'Fixture does not stamp'};}}}};
    """)
    page.goto((ROOT / 'index.html').as_uri())
    page.wait_for_function('!!(window.marker && marker.loadFile)')
    page.evaluate('text => {window.oldText=text}', OLD)
    page.evaluate('text => marker.loadFile(text, "")', CURRENT)
    page.wait_for_timeout(500)
    check('saved comment can be selected before opening its card', bool(select(page, '.cm-md-comment-text').strip()))
    page.locator('.cm-md-comment-author').first.click()
    page.wait_for_timeout(400)
    check('comment header opens its thread', page.locator('.cm-md-comment-card-on').count() == 1)
    check('opened comment remains selectable', bool(select(page, '.cm-md-comment-card-on .cm-md-comment-text').strip()))
    page.locator('.cm-md-comment-card-on').screenshot(path=str(OUT / 'comment-card.png'))
    page.evaluate('marker.runRail("comments")')
    page.wait_for_timeout(250)
    check('panel comment text is selectable', bool(select(page, '.cm-md-cpanel-text').strip()))
    check('panel quote is selectable', select(page, '.cm-md-cpanel-quote') == 'rate')
    page.locator('.cm-md-rail-panel').screenshot(path=str(OUT / 'comments-panel.png'))
    page.evaluate('marker.runRail("changes")')
    page.wait_for_selector('del.cm-md-chg-del')
    page.wait_for_timeout(300)
    check('removed word is selectable', select(page, 'del.cm-md-chg-del') == 'seasn')
    # Copy follows the focused widget/native selection, not a stale CM selection.
    copied = page.evaluate("""() => {const data=new DataTransfer();
      const event=new ClipboardEvent('copy',{bubbles:true,cancelable:true,clipboardData:data});
      document.activeElement.dispatchEvent(event);
      return event.defaultPrevented ? data.getData('text/plain') : getSelection().toString();} """)
    check('removed-word copy is plain text', copied == 'seasn')
    page.keyboard.type('notSaved')
    check('typing on history does not save it', page.evaluate('marker.flushEdits()') == CURRENT)
    removed_paragraph = select(page, '.cm-md-chg-delblock-body')
    check('removed paragraph is selectable', removed_paragraph == 'A')
    check('added word is selectable', select(page, '.cm-content .cm-md-chg-ins') == 'season')
    page.keyboard.type('winter')
    page.wait_for_timeout(650)
    check('inline typing reaches the save bridge', page.evaluate('saved.at(-1)') == CURRENT.replace('season', 'winter'))
    check('inline diff updates after typing', page.locator('.cm-md-chg-ins').filter(has_text='winter').count() == 1)
    check('baseline deletion remains after typing', page.locator('del.cm-md-chg-del').filter(has_text='seasn').count() == 1)
    check('comment metadata survives save', COMMENTS in page.evaluate('marker.flushEdits()'))
    page.screenshot(path=str(OUT / 'editable-inline.png'))
    page.keyboard.press('Meta+z')
    page.wait_for_timeout(450)
    check('Undo restores current document', page.evaluate('marker.flushEdits()') == CURRENT)
    select(page, '.cm-content .cm-md-chg-ins')
    page.evaluate("""() => {const data=new DataTransfer();data.setData('text/plain','seasn');
      document.activeElement.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));} """)
    page.wait_for_timeout(450)
    check('pasted deleted word reaches the save bridge', page.evaluate('saved.at(-1)') == CURRENT.replace('season', 'seasn'))
    page.click('button[title="Side by side"]')
    page.wait_for_timeout(350)
    doc = page.evaluate('marker.flushEdits()')
    page.locator('.cm-md-chg-pane-left .cm-content').click()
    page.keyboard.type('not saved')
    check('historical pane is read-only', page.evaluate('marker.flushEdits()') == doc)
    check('no page errors', not errors)
    browser.close()

print(json.dumps({'resources': str(RESOURCES), 'checks': checks, 'errors': errors}, indent=2))
print(f'{sum(ok for _,ok in checks)}/{len(checks)} passed', flush=True)
sys.exit(0 if all(ok for _,ok in checks) and not errors else 1)
