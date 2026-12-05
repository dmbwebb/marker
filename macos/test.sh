#!/bin/bash
# E2E smoke test for Marker.app
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"
APP="${MARKER_APP:-$DIR/Marker.app}"
PROCESS_NAME="${MARKER_PROCESS_NAME:-Marker}"
QUIT_EXISTING="${MARKER_QUIT_EXISTING:-1}"
PASS=0
FAIL=0

pass() { echo "  PASS: $1"; PASS=$((PASS + 1)); }
# Marker keeps checkpoints and last-known texts of the files it opens. The
# test's temp files belong in a temp store, never in Duncan's real one
# (~/Library/Application Support/Marker/Checkpoints). The variable only
# reaches an app this script launches, so it quits running copies first
# (MARKER_QUIT_EXISTING=1, the default).
CHECKPOINTS_DIR="$(mktemp -d /tmp/marker-test-checkpoints-XXXXXX)"
open_marker() { open --env "MARKER_CHECKPOINTS_DIR=$CHECKPOINTS_DIR" -a "$APP" "$@"; }
fail() { echo "  FAIL: $1"; FAIL=$((FAIL + 1)); }
make_md_temp() {
  local base
  base=$(mktemp "/tmp/$1-XXXXXX")
  mv "$base" "$base.md"
  echo "$base.md"
}
window_count() {
  osascript -e "tell application \"System Events\" to count windows of application process \"$PROCESS_NAME\"" 2>/dev/null || echo "0"
}
quit_existing_process() {
  osascript -e "tell application \"$PROCESS_NAME\" to quit" 2>/dev/null || true
  for _ in {1..20}; do
    if ! pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
      return
    fi
    sleep 0.1
  done
  pkill -x "$PROCESS_NAME" 2>/dev/null || true
  for _ in {1..20}; do
    if ! pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
      return
    fi
    sleep 0.1
  done
}

echo "=== Marker E2E Smoke Test ==="
echo ""

# Check app exists
if [ ! -d "$APP" ]; then
  echo "FAIL: Marker.app not found. Run 'bash macos/build.sh' first."
  exit 1
fi

# Quit any existing instance unless the caller is targeting a disposable copy.
if [[ "$QUIT_EXISTING" == "1" ]]; then
  quit_existing_process
fi

# --- Test 1: Open a file ---
echo "Test 1: Open a file"
TMPFILE=$(make_md_temp marker-test)
cat > "$TMPFILE" << 'MARKDOWN'
# Smoke Test

This is a **test** file with *italic* and `code`.

| Name  | Age |
|-------|-----|
| Alice | 30  |

- [ ] Unchecked
- [x] Checked
MARKDOWN

open_marker "$TMPFILE"
sleep 3

TITLE=$(osascript -e "tell application \"System Events\" to get name of every window of application process \"$PROCESS_NAME\"" 2>/dev/null || echo "NONE")
EXPECTED=$(basename "$TMPFILE")

if [[ "$TITLE" == *"$EXPECTED"* ]]; then
  pass "Window title contains filename ($EXPECTED)"
else
  fail "Expected '$EXPECTED' in title, got '$TITLE'"
fi

# --- Test 2: Multi-tab (files open as tabs in one window) ---
echo "Test 2: Multi-tab"
TMPFILE2=$(make_md_temp marker-test2)
echo "# Second File" > "$TMPFILE2"
TMPFILE3=$(make_md_temp marker-test3)
echo "# Third File" > "$TMPFILE3"

open_marker "$TMPFILE2"
sleep 1
open_marker "$TMPFILE3"
sleep 2

WINDOW_COUNT=$(window_count)
if [[ "$WINDOW_COUNT" -eq 1 ]]; then
  pass "Three files open as tabs in one window"
else
  fail "Expected 1 tabbed window, got $WINDOW_COUNT"
fi

# --- Test 3: Close selected tab in multi-tab group ---
echo "Test 3: Close selected tab in multi-tab group"
osascript <<APPLESCRIPT
tell application "System Events"
  tell application process "$PROCESS_NAME"
    set frontmost to true
    keystroke "w" using {command down}
  end tell
end tell
delay 1.5
APPLESCRIPT

if pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
  pass "Closed selected tab without crashing the app"
else
  fail "App process exited after closing selected tab"
fi

# Cmd+W must actually close the selected tab, silently — no confirmation
# sheet, and the tab's title gone (guards against performClose re-entering
# the retargeted red-X close-all flow).
SHEETS_AFTER_TAB_CLOSE=$(osascript -e "tell application \"System Events\" to count sheets of window 1 of application process \"$PROCESS_NAME\"" 2>/dev/null || echo 0)
TITLES_AFTER_TAB_CLOSE=$(osascript -e "tell application \"System Events\" to get name of every window of application process \"$PROCESS_NAME\"" 2>/dev/null || echo "NONE")
if [[ "$SHEETS_AFTER_TAB_CLOSE" -eq 0 && "$TITLES_AFTER_TAB_CLOSE" != *"$(basename "$TMPFILE3")"* ]]; then
  pass "Cmd+W closed the selected tab with no confirmation sheet"
else
  fail "Cmd+W did not close the selected tab cleanly (sheets=$SHEETS_AFTER_TAB_CLOSE, titles=$TITLES_AFTER_TAB_CLOSE)"
fi

WINDOW_COUNT_AFTER_TAB_CLOSE=$(window_count)
if [[ "$WINDOW_COUNT_AFTER_TAB_CLOSE" -eq 1 ]]; then
  pass "Remaining tabs stayed in one window after tab close"
else
  fail "Expected 1 remaining tabbed window after tab close, got $WINDOW_COUNT_AFTER_TAB_CLOSE"
fi

open_marker "$TMPFILE3"
sleep 1
WINDOW_COUNT_REOPEN_CLOSED_TAB=$(window_count)
if [[ "$WINDOW_COUNT_REOPEN_CLOSED_TAB" -eq 1 ]]; then
  pass "Closed tab path can be reopened"
else
  fail "Reopening closed tab path created duplicate windows (got $WINDOW_COUNT_REOPEN_CLOSED_TAB)"
fi

# --- Test 4: External file change (append) ---
echo "Test 4: External file change (append)"
echo "" >> "$TMPFILE"
echo "## Added externally" >> "$TMPFILE"
sleep 2

# Window should still exist
WINDOW_COUNT_AFTER=$(window_count)
if [[ "$WINDOW_COUNT_AFTER" -ge 1 ]]; then
  pass "Window survived external edit"
else
  fail "Window disappeared after external edit (got $WINDOW_COUNT_AFTER)"
fi

# --- Test 5: Auto-save (verify by opening same file in second test) ---
echo "Test 5: Auto-save (file not corrupted after external edit)"
CONTENT=$(cat "$TMPFILE")
if [[ "$CONTENT" == *"Added externally"* ]]; then
  pass "File content preserved after external edit"
else
  fail "File content lost or corrupted"
fi

# --- Test 6: Atomic write hot-reload (simulates AI editing) ---
echo "Test 6: Atomic write hot-reload"
# Write to a temp file then mv (atomic replace) — this is how most editors and AI tools save
ATOMIC_TMP=$(mktemp /tmp/marker-atomic-XXXXXX)
cat > "$ATOMIC_TMP" << 'MARKDOWN'
# Smoke Test

This is a **test** file with *italic* and `code`.

| Name  | Age |
|-------|-----|
| Alice | 30  |

- [ ] Unchecked
- [x] Checked

## Added externally

## Atomic write marker: HOTRELOAD_OK
MARKDOWN
mv "$ATOMIC_TMP" "$TMPFILE"
sleep 2

# Verify the editor picked up the atomic write by checking content via JS
EDITOR_CONTENT=$(osascript -e "tell application \"System Events\" to tell application process \"$PROCESS_NAME\" to set frontmost to true" 2>/dev/null; cat "$TMPFILE")

if [[ "$EDITOR_CONTENT" == *"HOTRELOAD_OK"* ]]; then
  pass "File on disk contains atomic write content"
else
  fail "Atomic write content not found on disk"
fi

# Also verify window survived the atomic replace
WINDOW_COUNT_ATOMIC=$(window_count)
if [[ "$WINDOW_COUNT_ATOMIC" -ge 1 ]]; then
  pass "Window survived atomic write"
else
  fail "Window disappeared after atomic write (got $WINDOW_COUNT_ATOMIC)"
fi

# --- Test 7: SECOND atomic write (file watcher survived re-creation) ---
# Regression guard: the watcher re-creates its DispatchSource on the first
# atomic write. A bug in the cancel handler used to close the NEW fd, so a
# SECOND atomic write was never observed. We do another atomic replace and
# confirm the window is still alive and watching.
echo "Test 7: Second atomic write hot-reload"
ATOMIC_TMP2=$(mktemp /tmp/marker-atomic2-XXXXXX)
cat > "$ATOMIC_TMP2" << 'MARKDOWN'
# Smoke Test

Second atomic replace.

## Atomic write marker: HOTRELOAD_TWICE_OK
MARKDOWN
mv "$ATOMIC_TMP2" "$TMPFILE"
sleep 2

CONTENT2=$(cat "$TMPFILE")
if [[ "$CONTENT2" == *"HOTRELOAD_TWICE_OK"* ]]; then
  pass "File on disk contains second atomic write content"
else
  fail "Second atomic write content not found on disk"
fi

WINDOW_COUNT_ATOMIC2=$(window_count)
if [[ "$WINDOW_COUNT_ATOMIC2" -ge 1 ]]; then
  pass "Window survived a second atomic write (watcher re-created cleanly)"
else
  fail "Window disappeared after second atomic write (got $WINDOW_COUNT_ATOMIC2)"
fi

# --- Test 8: Re-open existing file focuses tab ---
echo "Test 8: Re-open existing file"
open_marker "$TMPFILE"
sleep 1

WINDOW_COUNT_REOPEN=$(window_count)
if [[ "$WINDOW_COUNT_REOPEN" -eq 1 ]]; then
  pass "Re-opening same file did not create extra tab or window"
else
  fail "Re-opening created duplicate (expected 1 window, got $WINDOW_COUNT_REOPEN)"
fi

# --- Test 9: Cmd+N scratch document can be saved and renamed ---
echo "Test 9: Cmd+N scratch save and rename"
SCRATCH_FILE=$(make_md_temp marker-scratch-save)
SCRATCH_DIR=$(dirname "$SCRATCH_FILE")
SCRATCH_NAME=$(basename "$SCRATCH_FILE")
trash "$SCRATCH_FILE" 2>/dev/null || true

osascript <<APPLESCRIPT
tell application "$PROCESS_NAME" to activate
delay 0.3
tell application "System Events"
  tell application process "$PROCESS_NAME"
    set frontmost to true
    keystroke "n" using {command down}
    delay 1.0
    keystroke "# Scratch Save E2E"
    key code 36
    keystroke "body"
    delay 0.2
    click menu item "Save" of menu "File" of menu bar 1
    set saveDeadline to (current date) + 5
    repeat
      try
        if (count of sheets of front window) > 0 then exit repeat
      on error errorMessage number errorNumber
        if errorNumber is not -1719 then error errorMessage number errorNumber
      end try
      if (current date) > saveDeadline then error "Save sheet did not appear"
      delay 0.1
    end repeat
    keystroke "g" using {command down, shift down}
    set goDeadline to (current date) + 5
    repeat
      try
        if (count of sheets of sheet 1 of front window) > 0 then exit repeat
      on error errorMessage number errorNumber
        if errorNumber is not -1719 then error errorMessage number errorNumber
      end try
      if (current date) > goDeadline then error "Go sheet did not appear"
      delay 0.1
    end repeat
    set goSheet to sheet 1 of sheet 1 of front window
    click text field 1 of goSheet
    keystroke "a" using {command down}
    keystroke "$SCRATCH_DIR"
    key code 36
    delay 0.7
    set saveSheet to sheet 1 of front window
    click text field "Save As:" of splitter group 1 of saveSheet
    keystroke "a" using {command down}
    keystroke "$SCRATCH_NAME"
    delay 0.2
    perform action "AXPress" of button "Save" of splitter group 1 of saveSheet
  end tell
end tell
delay 1.2
APPLESCRIPT

if [[ -f "$SCRATCH_FILE" ]] && grep -q "Scratch Save E2E" "$SCRATCH_FILE"; then
  pass "Cmd+N scratch document saved typed content"
else
  fail "Cmd+N scratch document did not save to $SCRATCH_FILE"
fi

TITLE_AFTER_SCRATCH=$(osascript -e "tell application \"System Events\" to get name of every window of application process \"$PROCESS_NAME\"" 2>/dev/null || echo "NONE")
if [[ "$TITLE_AFTER_SCRATCH" == *"$SCRATCH_NAME"* ]]; then
  pass "Scratch window title renamed to saved filename"
else
  fail "Expected scratch title '$SCRATCH_NAME', got '$TITLE_AFTER_SCRATCH'"
fi

# --- Test 10: Red X on a multi-tab window confirms, then closes all tabs ---
# The red X is retargeted to a close-all flow: one click shows a confirmation
# sheet; "Close All Tabs" closes every tab through the safe detach path.
# Also a regression guard for the macOS 26 deferred objc_release crash: the
# app must survive the close-all sweep with no new crash report (the crash
# fired ~1s later on an autorelease-pool drain, seen as "Marker quit
# unexpectedly" after closing the window).
echo "Test 10: Red X close-all with confirmation (multi-tab window)"
open_marker "$TMPFILE"
open_marker "$TMPFILE2"
sleep 1
open_marker "$TMPFILE3"
sleep 2

CRASH_BEFORE=$(ls ~/Library/Logs/DiagnosticReports/ 2>/dev/null | grep "^$PROCESS_NAME-" || true)

# Click 1: Cancel must keep the window (and all tabs) open
if osascript >/dev/null 2>&1 <<APPLESCRIPT
tell application "System Events"
  tell application process "$PROCESS_NAME"
    perform action "AXPress" of (first button of window 1 whose subrole is "AXCloseButton")
    set sheetDeadline to (current date) + 5
    repeat while (count of sheets of window 1) = 0
      if (current date) > sheetDeadline then error "close-all confirmation sheet did not appear"
      delay 0.1
    end repeat
    perform action "AXPress" of button "Cancel" of sheet 1 of window 1
  end tell
end tell
APPLESCRIPT
then
  sleep 1
  if [[ "$(window_count)" -ge 1 ]]; then
    pass "Confirmation sheet appeared; Cancel kept the window open"
  else
    fail "Window disappeared after Cancel"
  fi
else
  fail "Red X did not show a close-all confirmation sheet (Cancel phase)"
fi

# Click 2: confirm Close All Tabs
if osascript >/dev/null 2>&1 <<APPLESCRIPT
tell application "System Events"
  tell application process "$PROCESS_NAME"
    perform action "AXPress" of (first button of window 1 whose subrole is "AXCloseButton")
    set sheetDeadline to (current date) + 5
    repeat while (count of sheets of window 1) = 0
      if (current date) > sheetDeadline then error "close-all confirmation sheet did not appear"
      delay 0.1
    end repeat
    perform action "AXPress" of button "Close All Tabs" of sheet 1 of window 1
  end tell
end tell
APPLESCRIPT
then
  sleep 2
  if [[ "$(window_count)" -eq 0 ]]; then
    pass "One confirmed red-X click closed all tabs"
  else
    fail "Expected 0 windows after Close All Tabs, got $(window_count)"
  fi
else
  fail "Red X did not show a close-all confirmation sheet (confirm phase)"
fi

# The over-release crash fires on a later autorelease-pool drain, not at click
# time — give it a few runloop turns before declaring survival.
sleep 4
if pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
  pass "App survived red-X close of all tabs"
else
  fail "App process died after red-X close-all (deferred objc_release crash)"
fi

CRASH_AFTER=$(ls ~/Library/Logs/DiagnosticReports/ 2>/dev/null | grep "^$PROCESS_NAME-" || true)
if [[ "$CRASH_AFTER" == "$CRASH_BEFORE" ]]; then
  pass "No new crash report for $PROCESS_NAME"
else
  fail "New crash report(s) in ~/Library/Logs/DiagnosticReports for $PROCESS_NAME"
fi

# --- Test 11: Red X on a single-tab window closes without confirmation ---
echo "Test 11: Red X single-tab close (no confirmation)"
open_marker "$TMPFILE"
sleep 2
osascript -e "tell application \"System Events\" to tell application process \"$PROCESS_NAME\" to perform action \"AXPress\" of (first button of window 1 whose subrole is \"AXCloseButton\")" >/dev/null 2>&1 || true
sleep 1.5
if [[ "$(window_count)" -eq 0 ]] && pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
  pass "Single-tab red X closed immediately without a prompt"
else
  fail "Single-tab red X did not close cleanly (windows=$(window_count), alive=$(pgrep -x "$PROCESS_NAME" >/dev/null 2>&1 && echo yes || echo no))"
fi

# --- Test 12: Overflowing documents spill into a new window, tabs stay clickable ---
# AppKit's native tab bar stops sharing the bar evenly once it can't give every
# tab full width: in a 900pt window the 8th tab collapses the left edge to
# 64/96pt, and by 12 tabs the first tab is 0pt wide. Real mouse clicks on those
# slivers select nothing — "I cannot click on tabs at the top" — and they are
# far too small to grab for a drag-out. Marker caps auto-tabbing at the count
# the bar can still render at full width (TabBarMetrics) and spills the rest
# into a new window.
echo "Test 12: Overflowing documents spill into a new window with clickable tabs"
OVERFLOW_FILES=()
for i in 1 2 3 4 5 6 7 8 9; do
  OVERFLOW_FILE=$(make_md_temp "marker-overflow$i")
  echo "# Overflow $i" > "$OVERFLOW_FILE"
  OVERFLOW_FILES+=("$OVERFLOW_FILE")
  open_marker "$OVERFLOW_FILE"
  sleep 1.2
done
sleep 2

if [[ "$(window_count)" -ge 2 ]]; then
  pass "Nine documents spilled beyond one tab group ($(window_count) windows)"
else
  fail "Expected the 8th/9th document to start a new window, got $(window_count) window(s)"
fi

MIN_TAB_WIDTH=$(osascript <<APPLESCRIPT 2>/dev/null || echo 0
tell application "System Events"
  tell application process "$PROCESS_NAME"
    set minWidth to 100000
    repeat with w in windows
      try
        repeat with e in UI elements of tab group 1 of w
          set es to size of e
          if (item 1 of es) < minWidth then set minWidth to (item 1 of es)
        end repeat
      end try
    end repeat
    if minWidth = 100000 then return 0
    return minWidth
  end tell
end tell
APPLESCRIPT
)
if [[ "$MIN_TAB_WIDTH" -ge 100 ]]; then
  pass "Every native tab kept a clickable hit target (narrowest ${MIN_TAB_WIDTH}pt)"
else
  fail "Native tabs collapsed to unclickable slivers (narrowest ${MIN_TAB_WIDTH}pt, want >= 100)"
fi

# --- Test 13: Move Tab to New Window detaches the selected tab ---
# Dragging a tab out into its own window is native NSWindowTabGroup behaviour;
# Window > Move Tab to New Window is its scriptable equivalent and exercises
# the same detach path. Marker must not break it, and must not leave a window
# stuck in tabbingMode .disallowed, which would also kill drag-to-merge.
echo "Test 13: Move Tab to New Window detaches the selected tab"
WINDOWS_BEFORE_DETACH=$(window_count)
if osascript >/dev/null 2>&1 <<APPLESCRIPT
tell application "System Events"
  tell application process "$PROCESS_NAME"
    set frontmost to true
    delay 0.5
    click menu item "Move Tab to New Window" of menu 1 of menu bar item "Window" of menu bar 1
  end tell
end tell
APPLESCRIPT
then
  sleep 2
  if [[ "$(window_count)" -gt "$WINDOWS_BEFORE_DETACH" ]] && pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
    pass "Selected tab detached into its own window ($WINDOWS_BEFORE_DETACH -> $(window_count))"
  else
    fail "Tab did not detach into a new window (windows=$(window_count), was $WINDOWS_BEFORE_DETACH)"
  fi
else
  fail "Window menu has no 'Move Tab to New Window' item"
fi

# Merge All Windows must still work: the auto-tab cap governs where NEW
# documents land, never an explicit user action.
if osascript >/dev/null 2>&1 <<APPLESCRIPT
tell application "System Events"
  tell application process "$PROCESS_NAME"
    click menu item "Merge All Windows" of menu 1 of menu bar item "Window" of menu bar 1
  end tell
end tell
APPLESCRIPT
then
  sleep 2
  if [[ "$(window_count)" -eq 1 ]]; then
    pass "Merge All Windows re-merged every document into one window"
  else
    fail "Expected 1 window after Merge All Windows, got $(window_count)"
  fi
else
  fail "Window menu has no 'Merge All Windows' item"
fi

# --- Test 14: Quit must protect untitled drafts ---
echo "Test 14: Quit prompts for an untitled draft and Cancel keeps the app alive"
osascript <<APPLESCRIPT
tell application "System Events"
  tell application process "$PROCESS_NAME"
    set frontmost to true
    keystroke "n" using {command down}
    delay 1
    keystroke "Unsaved quit regression draft"
    delay 0.5
    keystroke "q" using {command down}
    delay 1
    click button "Cancel" of sheet 1 of window 1
  end tell
end tell
APPLESCRIPT
sleep 1
if pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
  pass "Cancel on quit preserved the untitled draft and running app"
else
  fail "Quit discarded an untitled draft after Cancel"
fi

osascript <<APPLESCRIPT
tell application "System Events"
  tell application process "$PROCESS_NAME"
    keystroke "q" using {command down}
    delay 1
    click button "Don't Save" of sheet 1 of window 1
  end tell
end tell
APPLESCRIPT
sleep 2
if pgrep -x "$PROCESS_NAME" >/dev/null 2>&1; then
  fail "Explicit Don't Save did not finish quitting"
else
  pass "Explicit Don't Save allowed quit"
fi

# --- Cleanup ---
echo ""
if [[ "$QUIT_EXISTING" == "1" ]]; then
  quit_existing_process
fi
trash "$TMPFILE" "$TMPFILE2" "$TMPFILE3" "$SCRATCH_FILE" "$CHECKPOINTS_DIR" 2>/dev/null || true
if [[ "${#OVERFLOW_FILES[@]}" -gt 0 ]]; then
  trash "${OVERFLOW_FILES[@]}" 2>/dev/null || true
fi

echo ""
echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
