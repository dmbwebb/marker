// Offscreen WebKit check. Takes either a disposable app bundle or the visual harness HTML.
// swiftc -framework Cocoa -framework WebKit macos/link-popup-smoke.swift -o /tmp/marker-link-smoke
// /tmp/marker-link-smoke /tmp/MarkerLinkPreview.app /tmp/marker-links light 960
import Cocoa
import WebKit

final class LinkProbe: NSObject, WKNavigationDelegate {
    let width = Double(CommandLine.arguments[4])!
    lazy var view = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: 600))
    var window: NSWindow!
    let output = CommandLine.arguments[2]
    let theme = CommandLine.arguments[3]

    func start() {
        window = NSWindow(contentRect: NSRect(x: -3000, y: 0, width: width, height: 600),
                          styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        view.navigationDelegate = self
        var url = URL(fileURLWithPath: CommandLine.arguments[1])
        if url.pathExtension == "app" { url.appendPathComponent("Contents/Resources/index.html") }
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
            do { try png.write(to: URL(fileURLWithPath: "\(self.output)-\(suffix).png")) }
            catch { fputs("Snapshot write failed: \(error)\n", stderr); exit(1) }
            then()
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let setup = #"""
        window.assert = (ok, message) => { if (!ok) throw new Error(message); };
        window.load = text => window.marker ? window.marker.loadFile(text, 'file:///tmp/') : window._simulateExternalEdit(text);
        window.content = () => window.marker ? window.marker.flushEdits() : window._view.state.doc.toString();
        window.popup = () => document.querySelector('.cm-link-popup');
        window.button = text => [...popup().querySelectorAll('button')].find(b => b.textContent === text);
        window.clickLink = () => {
          const link = document.querySelector('.cm-md-link-text');
          const rect = link.getBoundingClientRect();
          for (const type of ['mousedown','mouseup','click']) link.dispatchEvent(new MouseEvent(type, {
            bubbles:true, cancelable:true, button:0, clientX:rect.left+3, clientY:rect.top+5
          }));
        };
        const style = document.createElement('style');
        style.textContent = '* {animation:none !important; transition:none !important;} #test-toolbar {display:none !important;}';
        document.head.append(style);
        window.sample = '# Project notes\n\nRead the [**project website**](https://example.com/research "Project details") before our next meeting.\n\nThe link stays readable while you edit its address.\n\n| Resource | Status |\n|---|---|\n| [Study materials](https://example.com/materials) | Ready |\n';
        load(sample);
        await new Promise(r => setTimeout(r, 300));
        clickLink();
        assert(popup(), 'Link popup missing');
        assert(!document.querySelector('.cm-content').textContent.includes('](https:'), 'Raw link syntax revealed');
        window.checkBounds = () => {
          const r = popup().getBoundingClientRect();
          assert(r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight, 'Popup outside viewport');
          assert(getComputedStyle(popup()).opacity !== '0', 'Popup invisible');
        };
        checkBounds();
        return 'PASS: click opens actions without revealing Markdown; popup fits viewport';
        """#
        let themeScript = theme == "dark" ? #"""
        for (const [name,value] of Object.entries({
          'editor-foreground':'#d4d4d4','editor-background':'#1e1e1e',
          'editorWidget-background':'#252526','input-background':'#3c3c3c',
          'input-foreground':'#ddd','input-border':'#606060','textLink-foreground':'#75b9ff'
        })) document.documentElement.style.setProperty('--vscode-'+name,value);
        document.body.style.background='#1e1e1e'; document.body.style.color='#d4d4d4';
        """# : ""
        run(setup + themeScript) {
            self.snapshot("preview") {
                self.run(#"""
                button('Edit link').click();
                assert(popup().querySelector('input').value === 'https://example.com/research', 'Wrong address');
                checkBounds();
                return 'PASS: edit field populated';
                """#) {
                    self.snapshot("edit") {
                        self.run(#"""
                        popup().querySelector('input').value = 'https://example.org/new path)';
                        popup().querySelector('form').requestSubmit();
                        assert(content() === sample.replace('https://example.com/research','https://example.org/new%20path%29'), 'URL edit changed other content');
                        assert(!popup(), 'Save did not dismiss');
                        clickLink(); button('Edit link').click();
                        popup().querySelector('input').value = 'https://cancelled.example';
                        button('Cancel').click();
                        assert(!content().includes('cancelled'), 'Cancel committed draft');
                        const tableLink = document.querySelector('a.cm-md-table-link');
                        tableLink.dispatchEvent(new MouseEvent('mousedown', {bubbles:true,cancelable:true}));
                        assert(popup().textContent.includes('https://example.com/materials'), 'Table popup missing');
                        button('Edit link').click();
                        popup().querySelector('input').value = 'https://example.org/materials';
                        popup().querySelector('form').requestSubmit();
                        assert(content().includes('[Study materials](https://example.org/materials)'), 'Table URL did not save');
                        return 'PASS: URL-only save, cancel and table-link edit in native WebKit';
                        """#) { exit(0) }
                    }
                }
            }
        }
    }
}

guard CommandLine.arguments.count == 5 else {
    fputs("Usage: marker-link-smoke APP_OR_HTML OUTPUT_PREFIX light|dark WIDTH\n", stderr); exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let probe = LinkProbe()
probe.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { fputs("Link smoke timed out\n", stderr); exit(1) }
app.run()
