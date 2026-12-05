// Run against a built bundle without touching the user's Marker windows:
// swiftc -framework Cocoa -framework WebKit macos/webview-smoke.swift -o /tmp/marker-webview-smoke
// /tmp/marker-webview-smoke /Applications/Marker.app /tmp/marker-editor.png
import Cocoa
import WebKit

final class SmokeProbe: NSObject, WKNavigationDelegate {
    let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 800))
    var window: NSWindow!
    let output = CommandLine.arguments[2]

    func start() {
        window = NSWindow(contentRect: NSRect(x: -3000, y: 0, width: 960, height: 800),
                          styleMask: .borderless, backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        view.navigationDelegate = self
        let url = URL(fileURLWithPath: CommandLine.arguments[1])
            .appendingPathComponent("Contents/Resources/index.html")
        view.loadFileURL(url, allowingReadAccessTo: URL(fileURLWithPath: "/"))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let script = #"""
        const sample = [
          'Marker audit fixture', '', '# Editing and rendering', '',
          'Text with **bold**, *italic*, `code` and a [link](https://example.com).', '',
          '| Item | Result |', '|---|---|', '| Table edit | Pending |', '',
          '- [x] Saved document', '- [ ] Draft document', '',
          'Formula: $\\frac{1}{2}$ and $\\href{javascript:alert(1)}{x}$.', '',
          '```mermaid', 'graph LR; A[Read]-->B[Edit];', '```', '',
          '```mermaid', 'graph LR; A[Read]-->B[Edit];', '```', ''
        ].join('\n');
        window.marker.loadFile(sample, 'file:///tmp/');
        await new Promise(resolve => setTimeout(resolve, 800));
        const cell = document.querySelector('td[data-col="1"]');
        cell.dispatchEvent(new MouseEvent('mousedown', {bubbles:true, cancelable:true, buttons:1}));
        const editing = document.querySelector('.cm-md-cell-editing');
        if (!editing) throw new Error('Table cell did not enter edit mode');
        editing.textContent = 'Saved';
        const content = window.marker.flushEdits();
        if (!content.includes('Saved') || content.includes('| Pending |')) throw new Error('Table draft was not committed');
        const unsafe = [...document.querySelectorAll('a[href]')].some(a => /^(javascript|data|vbscript):/i.test(a.getAttribute('href').replace(/[\x00-\x20]/g, '')));
        if (unsafe) throw new Error('Unsafe math link survived rendering');
        if (!document.querySelector('.cm-md-math-inline svg')) throw new Error('Math SVG missing');
        await new Promise(resolve => setTimeout(resolve, 500));
        const diagrams = document.querySelectorAll('.cm-md-mermaid-display svg').length;
        if (diagrams !== 2) throw new Error('Expected two duplicate diagrams, got ' + diagrams);
        const style = document.createElement('style');
        style.textContent = '* {animation:none !important; transition:none !important;}';
        document.head.append(style);
        return JSON.stringify({tableDraftSaved:true, mathSafe:true, diagrams, documentLength:content.length});
        """#
        view.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { result in
            switch result {
            case .failure(let error):
                fputs("FAIL: \(error)\n", stderr)
                exit(1)
            case .success(let value):
                print(value)
                self.view.takeSnapshot(with: nil) { image, error in
                    guard let image = image, let tiff = image.tiffRepresentation,
                          let bitmap = NSBitmapImageRep(data: tiff),
                          let png = bitmap.representation(using: .png, properties: [:]) else {
                        fputs("Snapshot failed: \(String(describing: error))\n", stderr)
                        exit(1)
                    }
                    do { try png.write(to: URL(fileURLWithPath: self.output)) }
                    catch { fputs("Snapshot write failed: \(error)\n", stderr); exit(1) }
                    print("Screenshot: \(self.output)")
                    exit(0)
                }
            }
        }
    }
}

guard CommandLine.arguments.count == 3 else {
    fputs("Usage: marker-webview-smoke APP_BUNDLE OUTPUT_PNG\n", stderr)
    exit(2)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let probe = SmokeProbe()
probe.start()
DispatchQueue.main.asyncAfter(deadline: .now() + 30) {
    fputs("Timed out waiting for editor smoke check\n", stderr)
    exit(1)
}
app.run()
