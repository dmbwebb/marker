"""Selecting near the end of a document must not scroll it (WebKit).

Portal's document panel jumped by up to 400px when a drag selection reached two
characters or a click ended one, in documents scrolled to their end (15 Nov
2026): CodeMirror redrew every line holding a selection match (those
highlights are now removed), and WebKit moved the scroller while the DOM
selection was written back. scroll-guard.ts puts the position back. This drives
real pointer gestures in Playwright's WebKit, in Portal's panel size, each on a
freshly loaded page, then checks that one far scroll in a long document stays
where it was put.

Build the embed first, then run with an output directory. An optional second
argument selects another embed bundle directory (the installed app's
`Contents/Resources/embed`, or a baseline that should fail).
"""
import json
import pathlib
import sys

from playwright.sync_api import sync_playwright

repo = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
bundle = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else repo / 'dist/embed'
source = '"' + '; '.join(f'Author {i} and Coauthor {i} (2024), A Study of Tax Administration and Public Services, '
                          f'NBER WP {32000 + i} (readings/author_{i}_2024_tax_administration.pdf)' for i in range(6)) + '"'
doc = ('---\nAnkified: true\nDeck: "Research::Development"\n'
       f'Source: {source}\nTopic: AI for development; State capacity; Taxation\n---\n\n'
       + '\n\n'.join(
           f'Examples of using algorithms to improve tax collection, group {g}\n'
           + '\n'.join(f'- Detecting tax fraud in region {g}.{i} - a machine learning model flagged firms that exist '
                       'only to sell fake invoices, and inspections found that it was more precise than the '
                       "officials' current rule of thumb (53% of its picks were fake vs 38% for officials)"
                       for i in range(4))
           for g in range(3)))
checks = []
errors = []


def check(name, ok, **detail):
    checks.append({'name': name, 'pass': bool(ok), **detail})
    print(('PASS ' if ok else 'FAIL ') + name + ' ' + json.dumps(detail), flush=True)


def load(page):
    page.set_content('<html><head></head><body><div id="panel" style="position:absolute;right:0;top:53px;'
                     'width:877px;height:1031px"></div></body></html>')
    page.add_style_tag(path=str(bundle / 'marker-embed.css'))
    page.add_style_tag(content='body{margin:0} #panel .cm-editor{height:100%;font-size:15px}'
                               ' #panel .cm-content{padding:1.5rem 30px 4rem 22px} #panel .cm-line{line-height:1.62}')
    page.add_script_tag(path=str(bundle / 'marker-embed.js'))
    page.evaluate('''doc => window.editor = MarkerEmbed.create({
      parent: document.getElementById('panel'), markdown: doc, contents: {minHeadings: 4}, changeMarks: true,
      spellcheck: true, comments: {author: 'Duncan'}, revealSyntax: 'focused', placeholder: '', onChange: () => {}
    })''', doc)
    page.wait_for_timeout(500)
    page.evaluate("() => { const s = document.querySelector('.cm-scroller'); s.scrollTop = s.scrollHeight; }")
    page.wait_for_timeout(400)


def point(page, which):
    """A character in the last fully visible list line, or one in the middle of the panel."""
    return page.evaluate('''which => {
      const scroller = document.querySelector('.cm-scroller'), box = scroller.getBoundingClientRect();
      const lines = [...document.querySelectorAll('.cm-line')].filter(line => line.textContent.length > 60
        && line.getBoundingClientRect().top > box.top + 20 && line.getBoundingClientRect().bottom < box.bottom - 10);
      const line = which === 'last' ? lines[lines.length - 1] : lines[Math.floor(lines.length / 2)];
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      let text; while ((text = walker.nextNode()) && text.data.trim().length < 20) {}
      const range = document.createRange(); range.setStart(text, 10); range.setEnd(text, 11);
      const rect = range.getBoundingClientRect();
      return {x: rect.left + 1, y: rect.top + rect.height / 2, top: scroller.scrollTop, max: scroller.scrollHeight - scroller.clientHeight};
    }''', which)


def drag(page, at, dx=12):
    page.mouse.move(at['x'], at['y'])
    page.mouse.down()
    for step in range(1, 5):
        page.wait_for_timeout(30)
        page.mouse.move(at['x'] + step * dx / 4, at['y'])
    page.wait_for_timeout(250)
    page.mouse.up()
    page.wait_for_timeout(250)


def state(page):
    return page.evaluate("() => ({top: document.querySelector('.cm-scroller').scrollTop, "
                         "selected: getSelection().toString().length})")


with sync_playwright() as p:
    browser = p.webkit.launch()
    page = browser.new_page(viewport={'width': 1728, 'height': 1084})
    page.on('pageerror', lambda error: errors.append(str(error)))
    for which in ('last', 'middle'):
        load(page)
        at = point(page, which)
        drag(page, at)
        after = state(page)
        check(f'drag selection in the {which} line keeps the scroll position',
              at['max'] > 50 and abs(after['top'] - at['top']) <= 2 and after['selected'] >= 2,
              before=at['top'], max=at['max'], **after)
    load(page)
    at = point(page, 'middle')
    drag(page, at, 40)
    selected = state(page)
    end = point(page, 'last')
    page.mouse.click(end['x'], end['y'])
    page.wait_for_timeout(300)
    after = state(page)
    check('a click ending a selection keeps the scroll position',
          at['max'] > 50 and abs(selected['top'] - at['top']) <= 2 and abs(after['top'] - at['top']) <= 2,
          before=at['top'], after_select=selected['top'], after_click=after['top'])
    page.screenshot(path=str(out / 'select-scroll-jump.png'))
    # A long document scrolled far in one write, as Portal restores a reading
    # position: WebKit sent it to the top while CodeMirror drew the new lines.
    long_doc = ('---\ntitle: "A long note"\nsource: https://example.com/a/long/source\ndate: 2026-11-13\n---\n\n'
                '# A long note\n\nAuthors, a venue, 13 November 2026.\n\n') + '\n\n'.join(f'## Section {i}\n\n' + ('The research team examined **important evidence** from '
                                                    'field observations and household interviews. ' * 12)
                           + '\n\n- First item\n- Second item with a [link](https://example.com).'
                           for i in range(8))
    for fraction in (.6, .8, 1):
        page.set_content('<html><head></head><body><div id="panel" style="width:877px;height:1031px"></div></body></html>')
        page.add_style_tag(path=str(bundle / 'marker-embed.css'))
        page.add_style_tag(content='body{margin:0} #panel .cm-editor{height:100%;font-size:15px}')
        page.add_script_tag(path=str(bundle / 'marker-embed.js'))
        page.evaluate('''doc => window.editor = MarkerEmbed.create({parent: document.getElementById('panel'),
          markdown: doc, contents: false, revealSyntax: 'focused', onChange: () => {}})''', long_doc)
        page.wait_for_timeout(400)
        landed = page.evaluate('''fraction => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => {
          const scroller = document.querySelector('.cm-scroller');
          const target = Math.round((scroller.scrollHeight - scroller.clientHeight) * fraction);
          scroller.scrollTop = target;
          setTimeout(() => done({target, top: scroller.scrollTop}), 400);
        })))''', fraction)
        check(f'one far scroll to {round(fraction * 100)}% of a long document stays there',
              # CodeMirror may then move it further on as it measures lines, keeping the text steady
              landed['target'] > 1000 and landed['top'] >= landed['target'] - 20, **landed)
    browser.close()

check('no page errors', not errors, errors=errors)
(out / 'select-scroll-jump.json').write_text(json.dumps(checks, indent=2))
sys.exit(0 if all(c['pass'] for c in checks) else 1)
