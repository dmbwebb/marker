"""Real-engine regression: arrow glyphs stay inside their slots in zoomed lists.

Build first with `node esbuild.js --visual`, then run with a Python environment
containing Playwright. Uses headless Chrome; no server or foreground app needed.
"""
import json
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DOC = """Arrow layout

Plain input --> outcome.

- Input --> outcome.
  - Nested input --> outcome.
    - Deep input --> outcome.
- --> Starts with an arrow.
- [ ] Task input --> outcome.
1. Ordered input --> outcome.
   1. Nested ordered input --> outcome.
- A long bullet with enough words to wrap in a narrow editor before the final input --> outcome.
"""

with sync_playwright() as p:
    browser = p.chromium.launch(channel="chrome", headless=True)
    page = browser.new_page(viewport={"width": 900, "height": 1400})
    page.goto((ROOT / "test/visual/index.html").as_uri())
    page.wait_for_function("!!window._view")
    page.evaluate("""doc => {
      const view = window._view;
      view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: doc},
                     selection: {anchor: 0}});
      document.querySelector('#test-toolbar').remove();
    }""", DOC)
    for width in [900, 420]:
        page.set_viewport_size({"width": width, "height": 1400})
        for size in [15, 24, 30]:
            page.evaluate("""size => {
              document.querySelector('.cm-content').style.fontSize = `${size}px`;
              window._view.requestMeasure();
            }""", size)
            page.wait_for_timeout(100)
            boxes = page.locator('.cm-md-arrow').evaluate_all("""arrows => arrows.map(el => {
              const box = el.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(el);
              const glyph = range.getBoundingClientRect();
              return {line: el.closest('.cm-line').textContent,
                      indent: getComputedStyle(el).textIndent,
                      left: glyph.left - box.left, right: box.right - glyph.right};
            })""")
            assert len(boxes) == 9, boxes
            bad = [b for b in boxes if b['left'] < -0.5 or b['right'] < -0.5]
            assert not bad, json.dumps({"width": width, "size": size, "bad": bad})
            assert page.evaluate("window._view.state.doc.toString()") == DOC
            print(f"PASS arrow bounds: width={width}, font={size}px, 9 arrows")
    browser.close()
