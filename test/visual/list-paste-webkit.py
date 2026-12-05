"""Copy list lines with real selection gestures and paste them in real WebKit.

Usage: python list-paste-webkit.py OUTPUT_DIR [APP_CONTENTS_RESOURCES]
Build with npm run build first when testing the worktree. Copy and paste go
through synthetic clipboard events with their own DataTransfer, never the
system pasteboard. Fails on bundles from before list-aware paste.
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
root = pathlib.Path(tempfile.mkdtemp(prefix='marker-list-paste-'))
bundle = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else None
sources = ([bundle / name for name in ('index.html', 'styles.css', 'editor.js')] if bundle else
           [repo / 'macos/index.html', repo / 'src/webview/styles.css', repo / 'dist/macos/editor.js'])
for source in sources:
    shutil.copy(source, root / source.name)

SOURCE = 'Intro paragraph here.\n\n- alpha one\n- beta two\n  - gamma nested\n- delta four\n\n1. first\n2. second\n3. third\n\nOutro text.'
VIEW = 'document.querySelector(".cm-content").cmTile.view'
COPY = '''() => {
  const data = new DataTransfer();
  document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('copy', {clipboardData: data, bubbles: true, cancelable: true}));
  return data.getData('text/plain');
}'''
PASTE = '''text => {
  const data = new DataTransfer();
  data.setData('text/plain', text);
  document.querySelector('.cm-content').dispatchEvent(new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true}));
  return window.marker.flushEdits();
}'''

checks = []
errors = []


def check(name, actual, expected):
    result = {'name': name, 'pass': actual == expected, 'actual': actual, 'expected': expected}
    checks.append(result)
    print(('PASS ' if result['pass'] else 'FAIL ') + json.dumps(result), flush=True)


def load(page, doc):
    page.evaluate('doc => window.marker.loadFile(doc, "")', doc)
    page.wait_for_timeout(100)


def caret(page, pos):
    page.evaluate(f'pos => {{ const v = {VIEW}; v.focus(); v.dispatch({{selection: {{anchor: pos}}}}); }}', pos)


def point(page, pos):
    return page.evaluate(f'pos => {{ const c = {VIEW}.coordsAtPos(pos); return [c.left, (c.top + c.bottom) / 2]; }}', pos)


def drag(page, start, end):
    page.mouse.move(*start)
    page.mouse.down()
    page.mouse.move(*end, steps=6)
    page.mouse.up()
    page.wait_for_timeout(80)


def at(text, needle, offset=0):
    return text.index(needle) + offset


def end_of(text, needle):
    return text.index(needle) + len(needle)


try:
    with sync_playwright() as p:
        browser = p.webkit.launch(timeout=30000)
        page = browser.new_page(viewport={'width': 1000, 'height': 800}, device_scale_factor=2)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto((root / 'index.html').as_uri())
        page.wait_for_function('!!(window.marker && window.marker.loadFile)')

        def copied(gesture):
            load(page, SOURCE)
            gesture()
            return page.evaluate(COPY)

        left = lambda: page.evaluate('document.querySelector(".cm-content").getBoundingClientRect().left') + 2
        clips = {
            # Triple-click: the whole line and its line break.
            'triple-click': copied(lambda: page.mouse.click(*point(page, at(SOURCE, 'beta', 2)), click_count=3)),
            # From left of the first bullet to the end of the next item.
            'drag from the bullets': copied(lambda: drag(page, (left(), point(page, at(SOURCE, 'alpha'))[1]),
                                                         point(page, end_of(SOURCE, 'beta two')))),
            # From the start of the first item's text: no marker on the first line.
            'drag from the text': copied(lambda: drag(page, point(page, at(SOURCE, 'alpha')),
                                                      point(page, end_of(SOURCE, 'beta two')))),
            # From the middle of an item into a nested one.
            'drag mid-item': copied(lambda: drag(page, point(page, at(SOURCE, 'alpha', 3)),
                                                 point(page, end_of(SOURCE, 'gamma nested')))),
            'numbered drag': copied(lambda: drag(page, (left(), point(page, at(SOURCE, 'first'))[1]),
                                                 point(page, end_of(SOURCE, 'second')))),
            'nested drag': copied(lambda: drag(page, (left(), point(page, at(SOURCE, 'beta'))[1]),
                                               point(page, end_of(SOURCE, 'gamma nested')))),
        }
        print('clips ' + json.dumps(clips), flush=True)

        def paste_into(doc, pos, clip):
            load(page, doc)
            caret(page, pos)
            return page.evaluate(PASTE, clip)

        target = '- one\n- \n- three'
        empty = target.index('- \n') + 2
        bullets_onto_empty = {
            'triple-click': '- one\n- beta two\n- three',
            'drag from the bullets': '- one\n- alpha one\n- beta two\n- three',
            'drag from the text': '- one\n- alpha one\n- beta two\n- three',
            'drag mid-item': '- one\n- ha one\n- beta two\n  - gamma nested\n- three',
            'numbered drag': '- one\n- first\n- second\n- three',
            'nested drag': '- one\n- beta two\n  - gamma nested\n- three',
        }
        for name, expected in bullets_onto_empty.items():
            check(f'{name} onto an empty bullet', paste_into(target, empty, clips[name]), expected)

        numbered = '1. one\n2. \n3. three'
        check('bullets onto an empty numbered item', paste_into(numbered, numbered.index('2. ') + 3, clips['drag from the bullets']),
              '1. one\n2. alpha one\n3. beta two\n4. three')
        check('nested bullets onto an empty numbered item', paste_into(numbered, numbered.index('2. ') + 3, clips['nested drag']),
              '1. one\n2. beta two\n   - gamma nested\n3. three')
        check('numbers onto an empty numbered item', paste_into(numbered, numbered.index('2. ') + 3, clips['numbered drag']),
              '1. one\n2. first\n3. second\n4. three')
        nested = '- one\n  - \n- three'
        check('nested source onto a nested empty bullet', paste_into(nested, nested.index('  - ') + 4, clips['nested drag']),
              '- one\n  - beta two\n    - gamma nested\n- three')
        check('an item into the middle of a line', paste_into('Some text here', 5, '- beta two'), 'Some beta twotext here')
        check('items at the end of an item', paste_into('- one\n- three', 5, clips['drag from the bullets']),
              '- one\n- alpha one\n- beta two\n- three')
        check('nested items on a blank line', paste_into('Para\n\n', 6, '  - gamma\n    - delta'), 'Para\n\n- gamma\n  - delta')

        # A caret-only copy is CodeMirror's linewise copy: its paste puts the
        # line above the caret's, untouched by list paste but renumbered.
        load(page, '1. alpha\n2. beta')
        caret(page, 3)
        linewise = page.evaluate(COPY)
        caret(page, len('1. alpha\n2. b'))
        check('linewise paste puts the line above and renumbers', page.evaluate(PASTE, linewise), '1. alpha\n2. alpha\n3. beta')

        # One paste, one undo step, with real keys.
        load(page, numbered)
        caret(page, numbered.index('2. ') + 3)
        page.evaluate(PASTE, clips['drag from the bullets'])
        page.screenshot(path=str(out / 'pasted.png'))
        page.keyboard.press('Meta+z')
        check('undo restores the empty item in one step', page.evaluate('window.marker.flushEdits()'), numbered)
        browser.close()
finally:
    subprocess.run(['trash', str(root)], check=True)

(out / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, indent=2) + '\n')
print(f'{sum(c["pass"] for c in checks)}/{len(checks)} passed, {len(errors)} page errors', flush=True)
raise SystemExit(0 if all(item['pass'] for item in checks) and not errors else 1)
