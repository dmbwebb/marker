"""Long focused-embed pointer selection: keep the word under the double click.

Build the embed first, then run with an output directory. An optional second
argument selects another embed bundle directory (for installed/baseline checks).
An optional third argument loads the selection-parse.ts test bundle instead,
finishing background parsing before the first click without moving the caret.
"""
import json
import pathlib
import sys

from playwright.sync_api import sync_playwright

repo = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
bundle = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else repo / 'dist/embed'
parse_fixture = pathlib.Path(sys.argv[3]) if len(sys.argv) > 3 else None
doc = '\n\n'.join(
    f'## Section {i}\n\nRecord{i}: '
    + ('The research team carefully examined **important evidence** from field observations '
       'and discussed implications for future household interviews. ' * 10)
    + '\n\n- First item in the detailed investigation\n'
      '- Second item with **bold text** and a [long link](https://example.com/a/long/url).'
    for i in range(120)
)
checks = []
errors = []


def check(name, ok, **detail):
    checks.append({'name': name, 'pass': bool(ok), **detail})
    print(('PASS ' if ok else 'FAIL ') + name + ' ' + json.dumps(detail), flush=True)


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(viewport={'width': 1100, 'height': 850})
    page.on('pageerror', lambda error: errors.append(str(error)))
    for size in (18, 24, 32):
        page.set_content('<html><head></head><body><button id="outside">Outside editor</button>'
                         '<div id="editor" style="width:550px;height:780px"></div></body></html>')
        page.add_style_tag(path=str(bundle / 'marker-embed.css'))
        page.add_style_tag(content=f'body {{margin:0}} #editor {{ --vscode-editor-font-size:{size}px;'
                                  ' --vscode-editor-font-family:system-ui; --vscode-editor-background:#fff;'
                                  ' --vscode-editor-foreground:#242424; } .cm-editor {height:100%}')
        page.add_script_tag(path=str(parse_fixture or bundle / 'marker-embed.js'))
        page.evaluate('''doc => window.editor = MarkerEmbed.create({
          parent: document.getElementById('editor'), markdown: doc, contents: false,
          comments: {author:'Duncan'}, revealSyntax:'focused', onChange:()=>{}
        })''', doc)
        if parse_fixture:
            parsed = page.evaluate('completeParsing()')
            check(f'{size}px parser advances without a pointer gesture',
                  parsed['complete'] and parsed['after'] > parsed['before'], **parsed)
        page.wait_for_timeout(500)
        for fraction in (.15, .4, .7):
            # Keep an old caret elsewhere, as when returning to a scrolled
            # Portal document from the conversation/composer.
            page.locator('#outside').click()
            page.locator('.cm-scroller').evaluate('(el,f)=>el.scrollTop=(el.scrollHeight-el.clientHeight)*f', fraction)
            page.wait_for_timeout(700)
            line = page.locator('.cm-line').evaluate_all('''lines => {
              const el = lines.find(e => {
                const r=e.getBoundingClientRect();
                return r.bottom>300 && r.top<600 && e.textContent.includes('research team');
              });
              if (!el) return null;
              const r=el.getBoundingClientRect();
              return {prefix:el.textContent.split(':')[0]+':', x:r.x+150, y:Math.max(r.y+14,330), top:r.top};
            }''')
            name = f'{size}px at {fraction:.0%}'
            check(name + ' has a visible paragraph', line is not None)
            if line is None:
                continue
            target = page.evaluate('''({x,y}) => {
              for (const dx of [0,8,-8,16,-16]) {
                const caret=document.caretRangeFromPoint(x+dx,y);
                const text=caret.startContainer.textContent, offset=caret.startOffset;
                const left=text.slice(0,offset).match(/[A-Za-z]*$/)?.[0] || '';
                const right=text.slice(offset).match(/^[A-Za-z]*/)?.[0] || '';
                const word=left+right;
                if (word) {
                  const range=document.createRange();
                  range.setStart(caret.startContainer,offset-left.length);
                  range.setEnd(caret.startContainer,offset+right.length);
                  const rect=range.getBoundingClientRect();
                  // Use the word centre, not a whitespace/bidi caret boundary.
                  return {x:rect.x+rect.width/2, y:rect.y+rect.height/2, word};
                }
              }
              return {x,y,word:''};
            }''', line)
            page.screenshot(path=str(out / f'before-{size}-{fraction}.png'))
            if parse_fixture and fraction == .15:
                # The paragraph can remain anchored while its words rewrap.
                # Measure the first down separately, before mouseup reveals syntax.
                word_rects = '''prefix => {
                  const line=[...document.querySelectorAll('.cm-line')]
                    .find(el=>el.textContent.startsWith(prefix));
                  const walker=document.createTreeWalker(line,NodeFilter.SHOW_TEXT);
                  const paragraph=line.getBoundingClientRect();
                  const words=[];
                  for(let node; node=walker.nextNode();) {
                    for(const match of node.textContent.matchAll(/[A-Za-z]+/g)) {
                      const range=document.createRange();
                      range.setStart(node,match.index); range.setEnd(node,match.index+match[0].length);
                      const rect=range.getBoundingClientRect();
                      words.push({word:match[0], x:rect.x-paragraph.x, y:rect.y-paragraph.y});
                    }
                  }
                  return words;
                }'''
                before_words = page.evaluate(word_rects, line['prefix'])
                page.mouse.move(target['x'], target['y'])
                page.mouse.down()
                page.evaluate('()=>new Promise(requestAnimationFrame)')
                after_words = page.evaluate(word_rects, line['prefix'])
                same_words = [w['word'] for w in before_words] == [w['word'] for w in after_words]
                movement = max((max(abs(a['x']-b['x']), abs(a['y']-b['y']))
                                for a, b in zip(before_words, after_words)), default=0)
                check(name + ' first mousedown does not rewrap words', same_words and movement <= 2,
                      max_word_movement=movement)
                page.screenshot(path=str(out / f'down-{size}-{fraction}.png'))
                page.mouse.up()
                page.mouse.down(click_count=2)
                page.mouse.up(click_count=2)
            else:
                page.mouse.dblclick(target['x'], target['y'])
            page.wait_for_timeout(700)
            after_top = page.locator('.cm-line').evaluate_all(
                '(lines,prefix)=>lines.find(el=>el.textContent.startsWith(prefix))?.getBoundingClientRect().top',
                line['prefix'])
            selected = page.evaluate('String(window.getSelection())')
            drift = None if after_top is None else after_top - line['top']
            check(name + ' keeps paragraph in place', drift is not None and abs(drift) <= 2, drift=drift)
            check(name + ' selects the word under the pointer', bool(target['word']) and selected == target['word'],
                  expected=target['word'], selected=selected)
            page.screenshot(path=str(out / f'after-{size}-{fraction}.png'))
        check(f'{size}px selection never edits the document', page.evaluate('window.editor.getMarkdown()') == doc)

    # Snapshot must not pin scroll for a later drag out of the viewport.
    page.locator('.cm-scroller').evaluate('el=>el.scrollTop=0')
    page.wait_for_timeout(300)
    page.mouse.move(160, 230)
    page.mouse.down()
    page.mouse.move(210, 845, steps=12)
    page.wait_for_timeout(400)
    check('drag beyond viewport still scrolls', page.locator('.cm-scroller').evaluate('el=>el.scrollTop') > 0)
    check('drag still selects text', bool(page.evaluate('String(window.getSelection())')))
    page.mouse.up()
    browser.close()

check('no browser errors', not errors)
(out / 'results.json').write_text(json.dumps({'checks': checks, 'errors': errors}, indent=2) + '\n')
raise SystemExit(0 if all(item['pass'] for item in checks) else 1)
