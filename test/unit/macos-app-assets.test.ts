import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const indexHtml = readFileSync('macos/index.html', 'utf8');
const markerSwift = readFileSync('macos/MarkerApp.swift', 'utf8');
const macosEditor = readFileSync('src/macos/editor.ts', 'utf8');
const smokeTest = readFileSync('macos/test.sh', 'utf8');

function sourceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  return source.slice(from, source.indexOf(end, from));
}

describe('Marker macOS app assets', () => {
  it('cache-busts bundled CSS and JavaScript resources for WKWebView reloads', () => {
    expect(indexHtml).toMatch(/href="styles\.css\?v=[^"]+"/);
    expect(indexHtml).toMatch(/src="editor\.js\?v=[^"]+"/);
  });
});

// These assert the presence of specific memory-safety / data-integrity fixes in
// the Swift source. The app can't be launched in this harness (and must not
// quit the user's running Marker.app), so these guard against regressing the
// fixes that the unit suite otherwise can't reach. See macos/test.sh for the
// behavioural E2E counterparts.
describe('Marker macOS app safety invariants', () => {
  it('removes the script message handler on window close (breaks the WKWebView retain cycle)', () => {
    expect(markerSwift).toContain('removeScriptMessageHandler(forName: "editor")');
  });

  it('closes the file-watcher fd captured locally, not the mutable self.fileDescriptor', () => {
    // The cancel handler must close the fd this source owns. Reading
    // self.fileDescriptor would close the NEW fd after a rename/atomic-write
    // re-create, killing hot-reload after the first atomic write.
    const cancelHandler = markerSwift.slice(
      markerSwift.indexOf('setCancelHandler'),
      markerSwift.indexOf('setCancelHandler') + 800
    );
    expect(cancelHandler).toContain('close(fd)');
    expect(cancelHandler).not.toContain('self?.fileDescriptor');
  });

  it('flushes pending debounced saves on window close and app termination', () => {
    expect(markerSwift).toContain('func flushPendingSave()');
    expect(markerSwift).toContain('func applicationShouldTerminate(');
  });

  it('makes tab/window close teardown idempotent before releasing native delegates', () => {
    const closeHandler = sourceBetween(
      markerSwift,
      'func windowWillClose',
      '// Handle Cmd+Click links opening in new window'
    );
    const beginCloseTeardown = sourceBetween(
      markerSwift,
      'private func beginCloseTeardown',
      'func windowWillClose'
    );
    const finishCloseCleanup = sourceBetween(
      markerSwift,
      'func finishCloseCleanup',
      '// MARK: Window delegate'
    );
    expect(markerSwift).toContain('var isClosing = false');
    expect(closeHandler).toContain('beginCloseTeardown()');
    expect(beginCloseTeardown).toContain('guard !isClosing else { return }');
    expect(beginCloseTeardown).toContain('isClosing = true');
    expect(beginCloseTeardown).toContain('AppDelegate.shared.windowClosed(self)');
    expect(closeHandler).not.toContain('removeScriptMessageHandler(forName: "editor")');
    expect(closeHandler).not.toContain('window.delegate = nil');
    expect(finishCloseCleanup).toContain('removeScriptMessageHandler(forName: "editor")');
    expect(finishCloseCleanup).toContain('webView.navigationDelegate = nil');
    expect(finishCloseCleanup).toContain('window.delegate = nil');
  });

  it('keeps closed native-tab controllers alive until AppKit finishes close teardown', () => {
    expect(markerSwift).toContain('var recentlyClosedWindows: [DocumentWindow] = []');

    const windowClosed = sourceBetween(
      markerSwift,
      'func windowClosed(_ docWindow: DocumentWindow)',
      'func windowPathChanged'
    );
    expect(windowClosed).toContain('recentlyClosedWindows.append(docWindow)');
    expect(windowClosed).toContain('DispatchQueue.main.async');
    expect(windowClosed).toContain('docWindow.finishCloseCleanup()');
    expect(windowClosed).toContain('self?.recentlyClosedWindows.removeAll { $0 === docWindow }');
    expect(windowClosed.indexOf('documentWindows.removeValue')).toBeLessThan(
      windowClosed.indexOf('recentlyClosedWindows.append(docWindow)')
    );
  });

  it('does not change native tab selection synchronously from windowShouldClose', () => {
    const shouldClose = sourceBetween(
      markerSwift,
      'func windowShouldClose',
      'func windowWillClose'
    );
    expect(shouldClose).toContain('requestClose()');
    expect(shouldClose).toContain('return false');
    expect(shouldClose).not.toContain('selectSiblingTabBeforeClose');
  });

  it('detaches a selected tab from its native tab group before closing it', () => {
    const detachedClose = sourceBetween(
      markerSwift,
      'private func closeDetachedFromTabGroup',
      '// MARK: Window delegate'
    );
    expect(detachedClose).toContain('tabGroup.windows.count > 1');
    expect(detachedClose).toContain('tabGroup.selectedWindow = replacementWindow');
    expect(detachedClose).toContain('tabGroup.removeWindow(window)');
    expect(detachedClose).toContain('window.orderOut(nil)');
    expect(detachedClose).toContain('beginCloseTeardown()');
    expect(detachedClose.indexOf('tabGroup.removeWindow(window)')).toBeLessThan(
      detachedClose.indexOf('window.orderOut(nil)')
    );
  });

  it('never returns a document close into AppKit NSWindow.__close (macOS 26 deferred objc_release crash)', () => {
    const shouldClose = sourceBetween(
      markerSwift,
      'func windowShouldClose',
      'func windowWillClose'
    );
    // Returning true from windowShouldClose lets AppKit's __close run. On
    // macOS 26, closing a window that has ever been part of a native tab
    // group that way over-releases tab-group state in the close animation
    // (_NSWindowTransformAnimation) and SIGSEGVs in objc_release on the next
    // autorelease-pool drain — the "Marker quit unexpectedly after closing
    // the red X with multiple tabs" crash. Every non-prompting close must go
    // through the detach + orderOut + teardown path instead.
    expect(shouldClose).not.toContain('return true');
    expect(shouldClose).toContain('requestClose()');
    // performClose is banned outright: on macOS 26 it performs a click on
    // the (retargeted) close button, re-entering closeButtonClicked.
    expect(markerSwift).not.toContain('.performClose(');
  });

  it('opts ARC-managed windows out of isReleasedWhenClosed double-release', () => {
    // NSWindow defaults to isReleasedWhenClosed=true; combined with ARC's own
    // release of the Swift reference, any close() path double-releases.
    expect(markerSwift).toContain('window.isReleasedWhenClosed = false');
  });

  it('retargets the red X to a confirmed close-all flow', () => {
    // The title-bar close button invokes AppKit's NSWindow.__close directly
    // (not performClose:), so the only clean intercept is retargeting the
    // standard close button. Multi-tab windows confirm before closing every
    // tab; a lone tab keeps the plain per-window close (no prompt).
    expect(markerSwift).toContain('window.standardWindowButton(.closeButton)');
    expect(markerSwift).toContain('closeButton.action = #selector(closeButtonClicked(_:))');

    const clickHandler = sourceBetween(
      markerSwift,
      '@objc private func closeButtonClicked',
      'private func confirmCloseAllTabs'
    );
    expect(clickHandler).toContain('confirmCloseAllTabs');
    expect(clickHandler).toContain('requestClose()');

    const confirm = sourceBetween(
      markerSwift,
      'private func confirmCloseAllTabs',
      '// MARK: Navigation delegate'
    );
    expect(confirm).toContain('addButton(withTitle: "Close All Tabs")');
    expect(confirm).toContain('addButton(withTitle: "Cancel")');
    expect(confirm).toContain('.alertFirstButtonReturn');
    expect(confirm).toContain('beginSheetModal');
  });

  it('sweeps close-all through each tab\'s safe close path, not AppKit close', () => {
    const sweep = sourceBetween(
      markerSwift,
      'func closeAllTabs(in window: NSWindow)',
      'func applicationShouldTerminateAfterLastWindowClosed'
    );
    // requestClose -> promptToSaveThenClose (dirty scratch) or
    // closeDetachedFromTabGroup -> detach + orderOut + teardown; untitled
    // documents with edits still prompt individually.
    expect(sweep).toContain('requestClose(');
    expect(sweep).not.toContain('.close()');
  });

  it('routes Cmd+W and the File menu through AppDelegate closeDocument', () => {
    expect(markerSwift).toContain('case ("w", false):');
    expect(markerSwift).toContain('#selector(AppDelegate.closeDocument(_:))');
    expect(markerSwift).toContain('@objc func closeDocument(_ sender: Any?)');
    expect(markerSwift).toContain('activeDocumentWindow()?.requestClose()');
    expect(markerSwift).toContain('title: "Close Window", action: #selector(AppDelegate.closeDocument(_:)), keyEquivalent: "w"');
    expect(markerSwift).not.toContain('title: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"');
  });

  it('keeps every native tab clickable by capping how many documents auto-tab into one window', () => {
    // Past the width AppKit can lay out at full size, the native tab bar
    // stacks the oldest tabs into 0-40pt slivers: real mouse clicks on them
    // select nothing and they are far too small to grab for a drag-out. New
    // documents therefore start their own window instead of overflowing a
    // full group. TabBarMetrics' arithmetic is covered for real (compiled and
    // executed) in macos-tab-capacity.test.ts.
    const init = sourceBetween(
      markerSwift,
      'let tabHost = DocumentWindow.autoTabHostWindow()',
      '/// The window AppKit would auto-tab a newly ordered-in document into.'
    );
    expect(init).toContain('DocumentWindow.tabGroupHasRoomForAnotherTab(tabHost)');
    expect(init).toContain('window.tabbingMode = joinsHostGroup ? .preferred : .disallowed');
    // The mode must be decided BEFORE the window is ordered in: AppKit
    // resolves auto-tabbing during makeKeyAndOrderFront.
    expect(init.indexOf('window.tabbingMode = joinsHostGroup')).toBeLessThan(
      init.indexOf('window.makeKeyAndOrderFront(nil)')
    );

    const hasRoom = sourceBetween(
      markerSwift,
      'static func tabGroupHasRoomForAnotherTab(_ host: NSWindow?) -> Bool',
      'func focus(activate: Bool = false)'
    );
    expect(hasRoom).toContain('host.tabGroup?.windows.count ?? 1');
    expect(hasRoom).toContain('TabBarMetrics.maxTabs(forWindowWidth: host.frame.width)');
  });

  it('restores preferred tabbing so the cap never blocks user-initiated merges', () => {
    // .disallowed also blocks dragging the window into another tab bar and
    // Window > Merge All Windows. The cap governs automatic placement only,
    // so the mode is restored on the next runloop turn, once AppKit has
    // finished resolving auto-tabbing for this window.
    const init = sourceBetween(
      markerSwift,
      'window.makeKeyAndOrderFront(nil)',
      '/// The window AppKit would auto-tab a newly ordered-in document into.'
    );
    expect(init).toContain('DispatchQueue.main.async');
    expect(init).toContain('self?.window.tabbingMode = .preferred');
  });

  it('resolves the auto-tab host without a key window (files opened with open -g)', () => {
    // keyWindow and mainWindow are both nil while the app is inactive, which
    // is the normal case for `open -g -a Marker file.md`. Falling through to
    // the frontmost visible document window keeps the cap working there.
    const host = sourceBetween(
      markerSwift,
      'static func autoTabHostWindow() -> NSWindow?',
      'static func tabGroupHasRoomForAnotherTab'
    );
    expect(host).toContain('NSApp.keyWindow');
    expect(host).toContain('NSApp.mainWindow');
    expect(host).toContain('NSApp.orderedWindows.first { $0.isVisible && isDocumentWindow($0) }');
    expect(markerSwift).toContain('static let documentTabbingIdentifier = "com.marker.document"');
    expect(markerSwift).toContain('window.tabbingIdentifier = DocumentWindow.documentTabbingIdentifier');
  });

  it('leaves dragging a tab out to a new window to AppKit', () => {
    // Detaching a tab by dragging it out of the bar is native NSWindowTabGroup
    // behaviour, and Window > Move Tab to New Window / Merge All Windows are
    // inserted by AppKit into the app's windowsMenu. Marker must not disable
    // tabbing outright or hand-roll those menu items.
    expect(markerSwift).toContain('app.windowsMenu = windowMenu');
    expect(markerSwift).not.toContain('NSWindow.allowsAutomaticWindowTabbing = false');
    expect(markerSwift).not.toContain('title: "Move Tab to New Window"');
    expect(markerSwift).not.toContain('title: "Merge All Windows"');
  });

  it('explicitly selects an existing native tab before focusing an already-open document', () => {
    expect(markerSwift).toContain('func focus(activate: Bool = false)');
    expect(markerSwift).toContain('tabGroup.selectedWindow = window');

    const openFile = sourceBetween(
      markerSwift,
      'func openFile(path: String)',
      'func windowClosed'
    );
    const saveConflict = sourceBetween(
      markerSwift,
      'private func presentSaveConflict',
      '// MARK: File watcher'
    );
    expect(openFile).toContain('existing.focus()');
    expect(saveConflict).toContain('existingWindow.focus(activate: true)');
    expect(saveConflict).not.toContain('existingWindow.window.makeKeyAndOrderFront(nil)');
  });

  it('percent-encodes link targets that are not already valid URLs', () => {
    expect(markerSwift).toContain('addingPercentEncoding');
    expect(markerSwift).toContain('static func resolveURL(');
  });

  it('blocks unsafe link schemes before asking macOS to open them', () => {
    expect(markerSwift).toContain('private static let unsafeLinkSchemes');
    expect(markerSwift).toContain('"javascript", "data", "vbscript"');
    expect(markerSwift).toContain('unsafeLinkSchemes.contains(scheme.lowercased()) ? nil : url');
    expect(markerSwift).toContain('private func openLink(_ string: String)');
    expect(markerSwift).toContain('NSWorkspace.shared.open(url)');
  });

  it('resolves relative markdown links against the current document directory', () => {
    expect(markerSwift).toContain('baseDirectory: documentDirectoryURL()');
    expect(markerSwift).toContain('currentFilePath: filePath');
    expect(markerSwift).toContain('private static func resolveFileURL(');
    expect(markerSwift).toContain('baseDirectory.appendingPathComponent(expandedPath)');
    expect(markerSwift).toContain('private static func splitFragment(');
  });

  it('surfaces failed document reads instead of leaving a blank editor silently', () => {
    expect(markerSwift).toContain('try String(contentsOfFile: filePath, encoding: .utf8)');
    expect(markerSwift).toContain('presentOpenError(error)');
    expect(markerSwift).toContain('private func presentOpenError(_ error: Error)');
  });

  it('reports autosave failures and keeps the document marked dirty', () => {
    expect(markerSwift).toContain('let result = Result');
    expect(markerSwift).toContain('try contentToSave.write(toFile: filePath, atomically: true, encoding: .utf8)');
    expect(markerSwift).toContain('case .failure(let error):');
    expect(markerSwift).toContain('self.window.isDocumentEdited = true');
    expect(markerSwift).toContain('self.presentSaveError(error)');
    expect(markerSwift).toContain('try lastSavedContent.write(toFile: filePath, atomically: true, encoding: .utf8)');
  });

  it('only inserts pasted images after image files are successfully written or copied', () => {
    expect(markerSwift).toContain('try imagesDirectory(in: docDir)');
    expect(markerSwift).toContain('try data.write(to: imageURL, options: .withoutOverwriting)');
    expect(markerSwift).toContain('try fm.copyItem(at: sourceURL, to: destURL)');
    expect(markerSwift).toContain('presentImageError(error)');
    expect(markerSwift).toContain('presentImageError(message: "The pasted image data was not valid.")');
    expect(markerSwift).not.toContain('try? data.write(to: imageURL)');
    expect(markerSwift).not.toContain('try? fm.copyItem(at: sourceURL, to: destURL)');
  });

  it('normalizes pasted image paths and avoids deleting the source image on self-copy', () => {
    expect(markerSwift).toContain('private func sourceURLForImagePath(_ sourcePath: String) -> URL');
    expect(markerSwift).toContain('if let url = URL(string: trimmed), url.isFileURL');
    expect(markerSwift).toContain('private func sanitizedImageFilename(_ filename: String) -> String?');
    expect(markerSwift).toContain('sourceURL.resolvingSymlinksInPath() == originalURL.resolvingSymlinksInPath()');
    expect(markerSwift).toContain('presentImageError(message: "The pasted image path did not include a filename.")');
  });

  it('wires Cmd+N and save commands for untitled scratch documents', () => {
    expect(markerSwift).toContain('final class MarkerWebView: WKWebView');
    expect(markerSwift).toContain('override func performKeyEquivalent(with event: NSEvent) -> Bool');
    expect(markerSwift).toContain('override func keyDown(with event: NSEvent)');
    expect(markerSwift).toContain('webView = MarkerWebView(frame: .zero, configuration: config)');
    expect(markerSwift).toContain('init(filePath: String? = nil');
    expect(markerSwift).toContain('DocumentWindow()');
    expect(markerSwift).toContain('case ("n", false):');
    expect(markerSwift).toContain('case ("s", false):');
    expect(markerSwift).toContain('case ("s", true):');
    expect(markerSwift).toContain('#selector(AppDelegate.newDocument(_:))');
    expect(markerSwift).toContain('#selector(AppDelegate.saveDocument(_:))');
    expect(markerSwift).toContain('#selector(AppDelegate.saveDocumentAs(_:))');
    expect(markerSwift).toContain('panel.beginSheetModal(for: window) { [self] response in');
    expect(markerSwift).toContain('let saved = self.saveDocument(to: url)');
    expect(markerSwift).toContain('completion?(saved)');
    expect(markerSwift).not.toContain('completion?(self.saveDocument(to: url))');
    expect(markerSwift).toContain('title: "New Markdown Document", action: #selector(AppDelegate.newDocument(_:)), keyEquivalent: "n"');
    expect(markerSwift).toContain('title: "Save", action: #selector(AppDelegate.saveDocument(_:)), keyEquivalent: "s"');
    expect(markerSwift).toContain('title: "Save As...", action: #selector(AppDelegate.saveDocumentAs(_:)), keyEquivalent: "S"');
    expect(markerSwift).toContain('NSSavePanel()');
    expect(markerSwift).toContain('windowPathChanged');
  });

  it('starts in a focused scratch document when no file is opened', () => {
    expect(markerSwift).toContain('if self.documentWindows.isEmpty {\n                self.launchScratchWindow = self.createScratchDocument()\n            }');
    expect(markerSwift).toContain('if !flag {\n            newDocument(nil)\n        }');
    expect(markerSwift).not.toContain('if self.documentWindows.isEmpty {\n                self.showOpenDialog()\n            }');
    expect(macosEditor).toContain('requestAnimationFrame(() => editor?.view.focus())');
  });

  it('discards an untouched launch scratch document if macOS delivers file-open events late', () => {
    expect(markerSwift).toContain('var launchScratchWindow: DocumentWindow?');
    expect(markerSwift).toContain('self.launchScratchWindow = self.createScratchDocument()');
    expect(markerSwift).toContain('removeLaunchScratchIfSafe()');

    const removeLaunchScratch = sourceBetween(
      markerSwift,
      'private func removeLaunchScratchIfSafe',
      '@objc func saveDocument'
    );
    const openURLs = sourceBetween(
      markerSwift,
      'func application(_ application: NSApplication, open urls: [URL])',
      'func openFile(path: String)'
    );
    expect(openURLs).toContain('removeLaunchScratchIfSafe()');
    expect(removeLaunchScratch).toContain('scratch.filePath == nil');
    expect(removeLaunchScratch).toContain('scratch.lastSavedContent.isEmpty');
    expect(removeLaunchScratch).toContain('!scratch.window.isDocumentEdited');
    // The safe close path: never AppKit's close (macOS 26 tab-group crash).
    expect(removeLaunchScratch).toContain('scratch.requestClose()');
  });

  it('does not activate Marker when macOS opens files in the background', () => {
    const openURLs = sourceBetween(
      markerSwift,
      'func application(_ application: NSApplication, open urls: [URL])',
      'func openFile(path: String)'
    );
    expect(openURLs).not.toContain('NSApp.activate');
  });

  it('preserves the selected tab when an agent opens files while Marker is active', () => {
    const openURLs = sourceBetween(
      markerSwift,
      'func application(_ application: NSApplication, open urls: [URL])',
      'func openFile(path: String)'
    );
    expect(openURLs).toContain('let selectedDocument = (NSApp.isActive && !userInitiated) ? activeDocumentWindow() : nil');
    expect(openURLs).toContain('selectedDocument?.focus()');
    expect(markerSwift).toContain('private func activeDocumentWindow() -> DocumentWindow?');
  });

  it('updates the Marker webview base URI after first save', () => {
    expect(markerSwift).toContain('window.marker.updateFromDisk(content, baseUri)');
    expect(macosEditor).toContain('updateFromDisk(content: string, baseUri?: string)');
    expect(macosEditor).toContain('editor.updateContent(content, baseUri, { mark: true })');
  });

  it('blocks Save As when another Marker window already owns the target path', () => {
    const saveDocumentTo = sourceBetween(
      markerSwift,
      'private func saveDocument(to url: URL) -> Bool',
      'private func suggestedSaveName()'
    );
    expect(markerSwift).toContain('existingWindow(forPath: resolvedPath, excluding: self)');
    expect(markerSwift).toContain('presentSaveConflict(for: url, existingWindow: existingWindow)');
    expect(markerSwift).toContain('private func presentSaveConflict(for url: URL, existingWindow: DocumentWindow)');
    expect(markerSwift).toContain('That document is already open.');
    expect(markerSwift).toContain('func existingWindow(forPath path: String, excluding docWindow: DocumentWindow) -> DocumentWindow?');
    expect(markerSwift).toContain('guard let existing = openWindows[path], existing !== docWindow');
    expect(saveDocumentTo.indexOf('existingWindow(forPath: resolvedPath')).toBeLessThan(
      saveDocumentTo.indexOf('pendingSave?.cancel()')
    );
  });

  it('E2E smoke coverage closes and reopens a selected tab in a multi-tab group', () => {
    expect(smokeTest).toContain('Test 3: Close selected tab in multi-tab group');
    expect(smokeTest).toContain('keystroke "w" using {command down}');
    expect(smokeTest).toContain('Closed selected tab without crashing the app');
    expect(smokeTest).toContain('Closed tab path can be reopened');
  });

  it('uses macOS-compatible mktemp templates for markdown smoke-test files', () => {
    expect(smokeTest).toContain('make_md_temp()');
    expect(smokeTest).not.toMatch(/mktemp \/tmp\/[^ \n"]*X+\.md/);
  });

  it('forces stale smoke-test app processes down when AppleScript quit misses them', () => {
    expect(smokeTest).toContain('quit_existing_process()');
    expect(smokeTest).toContain('pkill -x "$PROCESS_NAME"');
    expect(smokeTest).toContain('quit_existing_process');
  });
});

describe('selection theming variables', () => {
  it('defines the selection-match and inactive-selection colors for the light theme', () => {
    expect(indexHtml).toMatch(/--vscode-editor-selectionHighlightBackground:/);
    expect(indexHtml).toMatch(/--vscode-editor-inactiveSelectionBackground:/);
  });
});

describe('user open vs agent open (foreground / background)', () => {
  const openHandler = sourceBetween(
    markerSwift,
    'func application(_ application: NSApplication, open urls: [URL])',
    '@discardableResult'
  );
  const discriminator = sourceBetween(
    markerSwift,
    'func isUserInitiatedOpen() -> Bool',
    'func application(_ application: NSApplication, open urls: [URL])'
  );

  it('records the activation time AppKit reports and uses it as the discriminator', () => {
    expect(markerSwift).toContain('func applicationDidBecomeActive(_ notification: Notification)');
    expect(markerSwift).toContain('lastActivation = Date()');
    expect(discriminator).toContain('NSApp.isActive');
    expect(discriminator).toContain('timeIntervalSince(lastActivation) < AppDelegate.userOpenActivationWindow');
  });

  it('brings Marker forward and selects the tab on a user-initiated open', () => {
    expect(openHandler).toContain('let userInitiated = isUserInitiatedOpen()');
    expect(openHandler).toContain('lastOpened?.focus(activate: true)');
  });

  it('keeps the agent `open -g` path unchanged: no activation, previously selected tab restored', () => {
    expect(openHandler).toContain('(NSApp.isActive && !userInitiated) ? activeDocumentWindow() : nil');
    expect(openHandler).toContain('selectedDocument?.focus()');
    expect(openHandler).not.toContain('NSApp.activate(');
    // openFile itself never activates: the existing-tab branch selects the tab in place.
    const openFile = sourceBetween(markerSwift, 'func openFile(path: String) -> DocumentWindow', 'func windowClosed(');
    expect(openFile).toContain('existing.focus()');
    expect(openFile).not.toContain('activate');
  });
});

describe('Marker View menu word count', () => {
  it('offers Show/Hide Word Count under View with Option+Shift+W', () => {
    expect(markerSwift).toContain(
      'NSMenuItem(title: "Show Word Count", action: #selector(AppDelegate.toggleWordCount(_:)), keyEquivalent: "W")'
    );
    expect(markerSwift).toContain('wordCountItem.keyEquivalentModifierMask = [.option, .shift]');
    expect(markerSwift).toContain('viewMenu.addItem(wordCountItem)');
  });

  it('titles the item from the state every tab reports, and asks the page to toggle', () => {
    expect(markerSwift).toContain('case "wordCount":');
    expect(markerSwift).toContain('menuItem.title = wordCountVisible ? "Hide Word Count" : "Show Word Count"');
    expect(markerSwift).toContain('"window.marker.toggleWordCount()"');
    expect(macosEditor).toContain("postToSwift({ type: 'wordCount', visible })");
  });

  it('leaves every other menu item enabled when validating', () => {
    const validation = sourceBetween(markerSwift, 'func validateMenuItem(', '\n}');
    expect(validation).toContain('case #selector(toggleWordCount(_:)):');
    expect(validation).toMatch(/default:\s*return true/);
  });
});

describe('Marker history rail (Swift side)', () => {
  it('offers File > Stamp (no shortcut) and View > Contents, Comments, Changes (Command+Option+C), each running its rail button', () => {
    const railItem = sourceBetween(markerSwift, 'func railMenuItem(', '\n}');
    expect(railItem).toContain('action: #selector(AppDelegate.runRailItem(_:))');
    expect(railItem).toContain('item.keyEquivalentModifierMask = [.command, .option]');
    expect(railItem).toContain('item.representedObject = id');
    expect(markerSwift).toContain('fileMenu.addItem(railMenuItem("Stamp", id: "stamp"))');
    expect(markerSwift).toContain('viewMenu.addItem(railMenuItem("Contents", id: "contents"))');
    expect(markerSwift).toContain('viewMenu.addItem(railMenuItem("Comments", id: "comments"))');
    expect(markerSwift).toContain('viewMenu.addItem(railMenuItem("Changes", id: "changes", key: "c"))');
    expect(markerSwift).toContain('viewMenu.addItem(railMenuItem("Source", id: "source", key: "u"))');
    const action = sourceBetween(markerSwift, '@objc func runRailItem', '\n    }');
    expect(action).toContain('sender.representedObject as? String');
    expect(action).toContain('activeDocumentWindow()?.runRail(id)');
    expect(markerSwift).toContain('"window.marker.runRail(id)"');
  });

  it('offers View > Font… on Command+T, running the font rail button', () => {
    expect(markerSwift).toContain('NSMenuItem(title: "Font…", action: #selector(AppDelegate.runRailItem(_:)), keyEquivalent: "t")');
    expect(markerSwift).toContain('fontItem.representedObject = "font"');
    expect(markerSwift).toContain('viewMenu.addItem(fontItem)');
  });

  it('keeps every rail shortcut clear of the page\'s own Command+Option keys', () => {
    const keys = [...markerSwift.matchAll(/railMenuItem\("[^"]+", id: "[^"]+", key: "(.)"\)/g)].map((m) => m[1]);
    expect(keys.sort()).toEqual(['c', 'u']);
    // Taken in the page: Cmd+Alt+1-6, =, +, -, F, M, arrows (Marker), [ ] \ G (CodeMirror);
    // system-wide: Cmd+Alt+S (Duncan's screenshot shortcut). Cmd+Alt+U is the page's own
    // Source shortcut on purpose: it runs the same rail button the menu item runs.
    for (const key of keys) expect('123456=+-fm[]\\gs').not.toContain(key);
  });

  it('disables Stamp for untitled documents and every rail item without a document', () => {
    const validation = sourceBetween(markerSwift, 'func validateMenuItem(', '\n}');
    const rail = sourceBetween(validation, 'case #selector(runRailItem(_:)):', 'default:');
    expect(rail).toContain('guard let document = document else { return false }');
    expect(rail).toContain('return id != "stamp" || document.filePath != nil');
  });

  it('checks View > Source from the state the page reports, and keeps it across a reload', () => {
    const validation = sourceBetween(markerSwift, 'func validateMenuItem(', '\n}');
    expect(validation).toContain('if id == "source" { menuItem.state = document?.sourceView == true ? .on : .off }');
    expect(markerSwift).toContain('case "sourceView":');
    expect(markerSwift).toContain('"options": ["font": font, "source": sourceView, "author": MarkerUser.commentAuthor]');
    expect(macosEditor).toContain("onSourceViewChange: (on) => postToSwift({ type: 'sourceView', on })");
    expect(macosEditor).toContain('source: options?.source === true');
  });

  it('after Save As, forgets the old file\'s commit paths, moves its font and tells the page', () => {
    const saveAs = sourceBetween(markerSwift, 'private func saveDocument(to url: URL)', 'private func suggestedSaveName');
    const pathChanged = saveAs.indexOf('AppDelegate.shared.windowPathChanged(self');
    expect(saveAs).toContain('MarkerDocumentFonts.moveFont(font, from: oldPath, to: resolvedPath)');
    expect(saveAs.indexOf('commitPaths = [:]')).toBeGreaterThan(pathChanged);
    expect(saveAs.indexOf('notifyHistoryChanged()')).toBeGreaterThan(pathChanged);
  });

  it('lets queued last-known records land before quitting', () => {
    const termination = sourceBetween(markerSwift, 'private func prepareForTermination', 'func applicationShouldHandleReopen');
    const drain = termination.indexOf('MarkerCheckpoints.queue.sync {}');
    expect(drain).toBeGreaterThan(-1);
    expect(drain).toBeLessThan(termination.indexOf('application.reply(toApplicationShouldTerminate: true)'));
  });

  it('keeps git off the checkpoint queue when a file opens', () => {
    const noteOpened = sourceBetween(markerSwift, 'private func noteOpened(_ file: String)', '/// Keeps both sides');
    const global = noteOpened.indexOf('DispatchQueue.global(');
    expect(global).toBeGreaterThan(-1);
    expect(noteOpened.indexOf('MarkerGit.isTracked')).toBeGreaterThan(global);
    expect(sourceBetween(markerSwift, 'enum MarkerCheckpoints {', '// MARK: - MarkerDocumentFonts')).not.toContain('MarkerGit');
  });

  it('never sets GIT_LITERAL_PATHSPECS (hooks inherit it); Marker\'s own paths are :(literal)', () => {
    const git = sourceBetween(markerSwift, 'enum MarkerGit {', '// MARK: - MarkerCheckpoints');
    expect(git).not.toMatch(/env\["GIT_LITERAL_PATHSPECS"\]/);
    expect(git).toContain('var pathspec: String { ":(literal)" + path }');
    expect(git).not.toContain('"--", repo.path]');
  });

  it('reads git\'s output under a lock and stops reading when a hook\'s child holds the pipes', () => {
    const run = sourceBetween(markerSwift, 'static func run(_ arguments: [String]', 'struct Repo {');
    expect(run).toContain('readabilityHandler');
    expect(run).toContain('lock.lock()');
    expect(run).toContain('pipe.fileHandleForReading.readabilityHandler = nil');
    expect(run).not.toContain('readDataToEndOfFile');
  });

  it('answers history requests through a reply handler in the page world, removed on close', () => {
    expect(markerSwift).toContain('addScriptMessageHandler(self, contentWorld: .page, name: "history")');
    expect(markerSwift).toContain('WKScriptMessageHandlerWithReply');
    const cleanup = sourceBetween(markerSwift, 'func finishCloseCleanup', '// MARK: Window delegate');
    expect(cleanup).toContain('removeScriptMessageHandler(forName: "history", contentWorld: .page)');
    for (const op of ['"status"', '"list"', '"text"', '"stamp"']) {
      expect(sourceBetween(markerSwift, 'replyHandler: @escaping', 'private static func inBackground')).toContain(`case ${op}:`);
    }
  });

  it('runs git as a child process with an argument array, never a shell, prompts off, with a timeout', () => {
    const git = sourceBetween(markerSwift, 'enum MarkerGit {', '// MARK: - MarkerCheckpoints');
    expect(git).toContain('process.arguments = ["-c", "core.quotepath=off", "--no-pager"] + arguments');
    expect(git).toContain('env["GIT_TERMINAL_PROMPT"] = "0"');
    expect(git).toContain('exited.wait(timeout: .now() + timeout)');
    expect(git).not.toMatch(/\/bin\/(ba|z)?sh/);
    expect(git).not.toContain('"push"');
  });

  it('stamps only after the editor text is on disk: table drafts flushed, then the pending save', () => {
    const stamp = sourceBetween(markerSwift, 'private func stamp(_ reply', '/// Tells the page');
    const flushEdits = stamp.indexOf('withCurrentEditorContent');
    const flushSave = stamp.indexOf('self.flushPendingSave()');
    const commit = stamp.indexOf('MarkerGit.stamp(file: file)');
    expect(flushEdits).toBeGreaterThan(-1);
    expect(flushSave).toBeGreaterThan(flushEdits);
    expect(commit).toBeGreaterThan(flushSave);
    expect(stamp).toContain('self.notifyHistoryChanged()');
  });

  it('keeps an Outside edit checkpoint before applying an outside write', () => {
    const reload = sourceBetween(markerSwift, 'private func reloadIfChanged', 'private func stopFileWatcher');
    const keep = reload.indexOf('self.keepOutsideEdit(before: self.lastSavedContent, after: newContent');
    expect(keep).toBeGreaterThan(-1);
    expect(keep).toBeLessThan(reload.indexOf('self.lastSavedContent = newContent'));
    expect(keep).toBeLessThan(reload.indexOf('self.updateEditorContent(newContent)'));
  });

  it('notes edits made while Marker was closed before the page loads', () => {
    const initBody = sourceBetween(markerSwift, 'init(filePath: String? = nil', '/// The window AppKit would auto-tab');
    expect(initBody.indexOf('noteOpened(filePath)')).toBeGreaterThan(-1);
    expect(initBody.indexOf('noteOpened(filePath)')).toBeLessThan(initBody.indexOf('webView.loadFileURL'));
    // list() reads checkpoints through the same serial queue, so it sees what open noted.
    expect(sourceBetween(markerSwift, 'private func listHistory', '/// Saves the editor')).toContain('MarkerCheckpoints.queue.sync');
  });

  it('passes the document font to the page and stores the page\'s choice per file', () => {
    expect(markerSwift).toContain('"window.marker.loadFile(content, baseUri, options)"');
    expect(markerSwift).toContain('"options": ["font": font, "source": sourceView, "author": MarkerUser.commentAuthor]');
    expect(markerSwift).toContain('case "font":');
    expect(macosEditor).toContain("postToSwift({ type: 'font', font })");
  });
});
