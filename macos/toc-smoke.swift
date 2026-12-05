// Isolated real-WebKit layout checks; never touches the user's Marker windows.
// swiftc -framework Cocoa -framework WebKit macos/toc-smoke.swift -o /tmp/marker-toc-smoke
// /tmp/marker-toc-smoke APP_BUNDLE OUTPUT_PREFIX WIDTH light|dark [baseline]
import Cocoa
import WebKit

final class ContentsProbe: NSObject, WKNavigationDelegate {
    let width = Double(CommandLine.arguments[3])!
    lazy var view = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: 720))
    var window: NSWindow!

    func start() {
        let visible = ProcessInfo.processInfo.environment["MARKER_TOC_VISIBLE"] == "1"
        window = NSWindow(contentRect: NSRect(x: visible ? 100 : -4000, y: 0, width: width, height: 720),
                          styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        view.navigationDelegate = self
        let url = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("Contents/Resources/index.html")
        view.loadFileURL(url, allowingReadAccessTo: URL(fileURLWithPath: "/"))
    }

    func run(_ script: String, then: @escaping () -> Void) {
        view.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .failure(let error): fputs("FAIL: \(error)\n", stderr); exit(1)
            case .success(let value): print(value); then()
            }
        }
    }

    func snapshot(_ suffix: String, then: @escaping () -> Void) {
        view.takeSnapshot(with: nil) { image, error in
            guard let image = image, let tiff = image.tiffRepresentation,
                  let bitmap = NSBitmapImageRep(data: tiff),
                  let png = bitmap.representation(using: .png, properties: [:]) else {
                fputs("Snapshot failed: \(String(describing: error))\n", stderr); exit(1)
            }
            do { try png.write(to: URL(fileURLWithPath: "\(CommandLine.arguments[2])-\(suffix).png")) }
            catch { fputs("Snapshot write failed: \(error)\n", stderr); exit(1) }
            then()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let setup = #"""
        window.assert = (ok, message) => { if (!ok) throw new Error(message); };
        const style = document.createElement('style');
        style.textContent = '* {animation:none !important; transition:none !important;}';
        document.head.append(style);
        window.sample = '# Research notebook\n\nA quiet place to read, write and navigate. The contents should help you find your place without ever covering the document.\n\n## The question we want to answer\n\nHow can people make better decisions when information is incomplete? We begin with the choices they already face, and the constraints that shape them.\n\n## Evidence from the pilot\n\nThe first interviews helped us refine the questions. We kept the strongest measures and made the remaining tasks easier to understand.\n\n## A longer section title that should wrap comfortably instead of disappearing\n\nLong headings remain readable in the sidebar.\n\n' + Array.from({length:36}, (_,i) => `## Section ${i+4}: fieldwork notes\n\nThese notes keep the document long enough to test independent scrolling.\n\n`).join('');
        window.marker.loadFile(sample, 'file:///tmp/');
        await new Promise(r => setTimeout(r, 500));
        window.toggle = () => document.querySelector('.cm-md-toc-toggle');
        window.host = () => document.querySelector('.cm-md-toc-host');
        window.checkBounds = () => {
          const h = host().getBoundingClientRect();
          const s = document.querySelector('.cm-scroller').getBoundingClientRect();
          assert(h.right <= s.left + 1 || h.bottom <= s.top + 1, 'Contents overlaps document scroller');
          assert(h.left >= 0 && h.right <= innerWidth + 1, 'Contents outside viewport');
          assert(s.width >= Math.min(300, innerWidth), 'Document squeezed too far');
          assert(s.height > 300, 'Document too short');
          assert(document.documentElement.scrollWidth <= innerWidth, 'Horizontal page overflow');
          const content = document.querySelector('.cm-content');
          assert(content.getBoundingClientRect().right <= s.right + 1, 'Document text overflows reduced reading pane: ' + JSON.stringify({style:content.getAttribute('style'), width:content.clientWidth, available:s.width}));
          assert(content.scrollWidth <= content.clientWidth + 1, 'Document lines overflow reduced reading pane');
          for (const item of host().querySelectorAll('.cm-md-toc-item')) {
            assert(item.scrollWidth <= item.clientWidth + 1, 'Heading overflows its button');
          }
          return {sidebar: {x:h.x,y:h.y,width:h.width,height:h.height}, editor:{x:s.x,y:s.y,width:s.width,height:s.height}};
        };
        """#
        let dark = CommandLine.arguments[4] == "dark" ? #"""
        for (const [name,value] of Object.entries({
          'editor-foreground':'#d4d4d4','editor-background':'#1e1e1e',
          'sideBar-background':'#252526','descriptionForeground':'#b6b6b6',
          'editorWidget-border':'#505050','textLink-foreground':'#75b9ff'
        })) document.documentElement.style.setProperty('--vscode-'+name,value);
        document.body.style.background = '#1e1e1e';
        """# : ""
        let baseline = CommandLine.arguments.count > 5
        run(setup + dark) {
            self.snapshot("initial") {
                self.run(baseline ? #"""
                document.dispatchEvent(new MouseEvent('mousemove', {clientX:30, clientY:240, bubbles:true}));
                return 'BASELINE: hover-expanded contents';
                """# : #"""
                assert(toggle(), 'Contents toggle missing');
                if (toggle().getAttribute('aria-expanded') !== 'true') toggle().click();
                await new Promise(r => setTimeout(r, 100));
                assert(toggle().getAttribute('aria-expanded') === 'true', 'Toggle did not open');
                assert(document.querySelector('nav[aria-label="Table of contents"]'), 'Navigation landmark missing');
                assert(host().querySelector('[aria-current="location"]'), 'Current section missing');
                return JSON.stringify({open:checkBounds()});
                """#) {
                    self.snapshot("open") {
                        if baseline { exit(0) }
                        self.run(#"""
                        const list = document.querySelector('.cm-md-toc-panel');
                        assert(list.scrollHeight > list.clientHeight, 'Long outline should scroll independently');
                        list.scrollTop = 300;
                        assert(list.scrollTop > 0, 'Cannot scroll outline');
                        assert(document.querySelector('.cm-scroller').scrollTop === 0, 'Outline scroll moved document');
                        document.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown', {
                          key:'f', code:'KeyF', metaKey:true, bubbles:true, cancelable:true
                        }));
                        const find = document.querySelector('.cm-md-find');
                        assert(find, 'Find did not open');
                        const f = find.getBoundingClientRect();
                        const reading = document.querySelector('.cm-scroller').getBoundingClientRect();
                        assert(f.left >= reading.left && f.right <= reading.right + 1 && f.bottom <= reading.top + 1, 'Find overlaps contents or document');
                        find.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}));
                        assert(!document.querySelector('.cm-md-find'), 'Find did not close');
                        toggle().click();
                        assert(toggle().getAttribute('aria-expanded') === 'false', 'Toggle did not close');
                        document.dispatchEvent(new MouseEvent('mousemove', {clientX:20, clientY:200, bubbles:true}));
                        assert(toggle().getAttribute('aria-expanded') === 'false', 'Accidental hover expansion');
                        assert(window.marker.flushEdits() === sample, 'Contents interactions changed the document');
                        return JSON.stringify({closed:checkBounds(), documentPreserved:window.marker.flushEdits() === sample});
                        """#) {
                            self.snapshot("closed") {
                                let navigation = ProcessInfo.processInfo.environment["MARKER_TOC_VISIBLE"] == "1" ? #"""
                                toggle().click();
                                const destination = document.querySelectorAll('.cm-md-toc-item')[20];
                                const title = destination.textContent;
                                destination.click();
                                await new Promise(r => setTimeout(r, 500));
                                assert(document.querySelector('.cm-scroller').scrollTop > 500, 'Section click did not scroll');
                                assert(host().querySelector('[aria-current="location"]').textContent === title, 'Wrong section after jump');
                                assert(window.marker.flushEdits() === sample, 'Navigation changed the document');
                                if (innerWidth < 760) assert(toggle().getAttribute('aria-expanded') === 'false', 'Compact outline stayed open after navigation');
                                console.log('PASS: distant-heading navigation, current section and document preservation');
                                """# : ""
                                self.run(navigation + #"""
                                window.marker.loadFile('# Short note\n\nNo navigation needed.', 'file:///tmp/');
                                assert(host().hidden, 'Short note has empty navigation chrome');
                                assert(!document.querySelector('.cm-md-toc-open'), 'Short note retains sidebar space');
                                return 'PASS: non-overlapping layout, independent scrolling, explicit toggle, short-note cleanup';
                                """#) { exit(0) }
                            }
                        }
                    }
                }
            }
        }
    }
}

guard CommandLine.arguments.count >= 5 else {
    fputs("Usage: marker-toc-smoke APP_BUNDLE OUTPUT_PREFIX WIDTH light|dark [baseline]\n", stderr); exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let probe = ContentsProbe()
probe.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { fputs("Contents smoke timed out\n", stderr); exit(1) }
app.run()
