"""Check comment anchoring during real text-size shortcuts in WebKit.

Build first, then run with an output directory and optionally an installed
Marker.app Contents/Resources directory. Uses only an invented document.
"""
import json
import pathlib
import shutil
import sys
import tempfile

from playwright.sync_api import sync_playwright

repo = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
root = pathlib.Path(tempfile.mkdtemp(prefix="marker-comments-zoom-"))
bundle = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else None
sources = [bundle / name for name in ("index.html", "styles.css", "editor.js")] if bundle else [
    repo / "macos/index.html", repo / "src/webview/styles.css", repo / "dist/macos/editor.js",
]
for source in sources:
    shutil.copy(source, root / source.name)

doc = "\n\n".join(["A short paragraph before the comment."] * 6) + "\n\n" + (
    "The <!--c1-->measured result<!--/c1--> needs checking.\n\n"
    "<!-- Comments (Marker)\nc1 on \"measured result\"\n"
    "  Duncan 2026-11-19 11:00: Check this result.\n-->\n"
)
results = []
errors = []

with sync_playwright() as playwright:
    browser = playwright.webkit.launch()
    page = browser.new_page(viewport={"width": 1320, "height": 900}, device_scale_factor=2)
    page.on("pageerror", lambda error: errors.append(str(error)))
    for width in (1320, 900):
        page.set_viewport_size({"width": width, "height": 900})
        page.goto((root / "index.html").as_uri())
        page.wait_for_function("!!window.marker?.loadFile")
        page.evaluate("doc => window.marker.loadFile(doc, '')", doc)
        page.wait_for_timeout(500)
        page.evaluate("""() => {
          const view = document.querySelector('.cm-content').cmTile.view;
          const from = view.state.doc.toString().indexOf('measured result');
          view.dispatch({selection: {anchor: from + 2}, userEvent: 'select'});
          view.focus();
        }""")
        page.wait_for_timeout(500)
        page.locator('.cm-md-comment-card-on').wait_for(state='attached')
        for direction, key in (("grow", "Meta+Alt+Equal"), ("shrink", "Meta+Alt+Minus")):
            before = page.locator('.cm-editor').evaluate("el => parseFloat(getComputedStyle(el).fontSize)")
            page.evaluate("""() => {
              window.zoomFrames = new Promise((resolve, reject) => {
                const frames = [];
                const timeout = setTimeout(() => reject(new Error('Animation frames did not advance')), 5000);
                const sample = () => {
                  try {
                    const card = document.querySelector('.cm-md-comment-card-on');
                    const actual = new DOMMatrix(getComputedStyle(card).transform);
                    const target = new DOMMatrix(card.style.transform);
                    frames.push({error: Math.abs(actual.m42 - target.m42),
                      font: getComputedStyle(document.querySelector('.cm-editor')).fontSize});
                    if (frames.length < 45) requestAnimationFrame(sample);
                    else { clearTimeout(timeout); resolve(frames); }
                  } catch (error) { clearTimeout(timeout); reject(error); }
                };
                requestAnimationFrame(sample);
              });
            }""")
            for _ in range(4):
                page.keyboard.press(key)
                page.wait_for_timeout(35)
            frames = page.evaluate("window.zoomFrames")
            after = page.locator('.cm-editor').evaluate("el => parseFloat(getComputedStyle(el).fontSize)")
            gap = page.evaluate("""() => {
              const view = document.querySelector('.cm-content').cmTile.view;
              const pos = view.state.doc.toString().indexOf('measured result');
              const anchor = view.coordsAtPos(pos, 1);
              const card = document.querySelector('.cm-md-comment-card-on').getBoundingClientRect();
              const wide = !!document.querySelector('.cm-md-comments-margin');
              return Math.abs(card.top - (wide ? anchor.top - 6 : anchor.bottom + 10));
            }""")
            result = {
                "width": width, "direction": direction,
                "font_delta": after - before,
                "max_vertical_animation_lag": max(frame["error"] for frame in frames),
                "sampled_font_sizes": sorted(set(frame["font"] for frame in frames)),
                "final_anchor_gap": gap,
                "document_unchanged": page.evaluate("window.marker.flushEdits()") == doc,
            }
            result["pass"] = (
                after - before == (4 if direction == "grow" else -4)
                and result["max_vertical_animation_lag"] < 1
                and gap < 1 and result["document_unchanged"]
            )
            results.append(result)
            print(json.dumps(result), flush=True)
            page.screenshot(path=str(out / f"{width}-{direction}.png"))
    browser.close()

(out / "results.json").write_text(json.dumps({"checks": results, "errors": errors}, indent=2) + "\n")
assert not errors, errors
assert all(result["pass"] for result in results), results
