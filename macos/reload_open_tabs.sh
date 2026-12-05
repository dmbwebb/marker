#!/bin/bash
# Reload every open Marker tab (View > Reload: saves first, keeps drafts) so a
# webview-only install reaches documents that were already open, then put each
# window back on the tab it showed and return focus to the app that had it.
# Each reload brings its window to the front, so run it when Duncan is idle or
# has asked for it. Usage: macos/reload_open_tabs.sh [ProcessName]  (default Marker)
set -euo pipefail
PROCESS="${1:-Marker}"

if ! pgrep -x "$PROCESS" >/dev/null; then
    echo "$PROCESS is not running; nothing to reload."
    exit 0
fi

osascript - "$PROCESS" <<'AS'
on run argv
  set procName to item 1 of argv
  tell application "System Events"
    set previousApp to bundle identifier of first process whose frontmost is true
    set startNames to name of windows of process procName
    set frontmost of process procName to true
  end tell
  delay 0.3
  set report to ""
  set failures to 0
  repeat with startName in startNames
    tell application "System Events" to tell process procName
      perform action "AXRaise" of (first window whose name is (startName as text))
      delay 0.3
      set tabBars to (UI elements of window 1 whose role is "AXTabGroup")
    end tell
    -- A window with one tab shows no tab bar: reload it as it is.
    if (count of tabBars) is 0 then
      my reloadFrontTab(procName)
      set report to report & "reloaded: " & (startName as text) & linefeed
    else
      tell application "System Events" to tell process procName
        set tabBar to item 1 of tabBars
        set selectedFlags to value of radio buttons of tabBar
        set tabNames to name of radio buttons of tabBar
      end tell
      set originalTab to 1
      repeat with i from 1 to count of selectedFlags
        if item i of selectedFlags is true then set originalTab to i
      end repeat
      repeat with i from 1 to count of tabNames
        if not my selectTab(procName, i) then set failures to failures + 1
        my reloadFrontTab(procName)
        set report to report & "reloaded: " & (item i of tabNames) & linefeed
      end repeat
      my selectTab(procName, originalTab)
    end if
  end repeat
  -- By bundle id: activating by process name did not return focus to Portal.
  if previousApp is not missing value then tell application id previousApp to activate
  if failures > 0 then error (report & failures & " tab(s) could not be selected") number 1
  return report & "focus returned to: " & previousApp
end run

-- Each native tab is its own window, so window 1 changes whenever another tab is
-- selected: query the tab group afresh each time rather than reuse a stored reference.
on selectTab(procName, i)
  tell application "System Events" to tell process procName
    click radio button i of (first UI element of window 1 whose role is "AXTabGroup")
    repeat 40 times
      try
        if value of radio button i of (first UI element of window 1 whose role is "AXTabGroup") is true then return true
      end try
      delay 0.05
    end repeat
  end tell
  return false
end selectTab

on reloadFrontTab(procName)
  tell application "System Events" to tell process procName
    click menu item "Reload" of menu "View" of menu bar item "View" of menu bar 1
  end tell
  delay 0.6
end reloadFrontTab
AS
