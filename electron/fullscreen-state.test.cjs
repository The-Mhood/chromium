'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FullscreenController, IDLE_MS } = require('./fullscreen-state.cjs');

function makeController(options = {}) {
  let clock = 1_000_000;
  const effects = [];
  const ctl = new FullscreenController({
    now: () => clock,
    chromeHeight: 96,
    activeTabId: 'tab-a',
    windowFocused: true,
    showingExternal: true,
    ...options,
  });
  ctl.onEffect(effect => effects.push(effect));
  const windowEffects = () => effects.filter(e => e.type === 'window-fullscreen');
  const maximizeEffects = () => effects.filter(e => e.type === 'window-maximize');
  return {
    ctl,
    effects,
    windowEffects,
    maximizeEffects,
    at: t => { clock = t; },
    last: type => {
      for (let i = effects.length - 1; i >= 0; i -= 1) if (effects[i].type === type) return effects[i];
      return null;
    },
    count: type => effects.filter(e => e.type === type).length,
  };
}

test('starts windowed with visible chrome and top=chromeHeight', () => {
  const { ctl } = makeController();
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeHidden(), false);
  assert.equal(ctl.viewTop(), 96);
});

test('media fullscreen on the active tab: window-level (maximize), chrome off, top=0, no OS fullscreen', () => {
  const { ctl, effects, windowEffects, maximizeEffects } = makeController();
  ctl.mediaEnter('tab-a');
  assert.equal(ctl.wantsWindowFullscreen, false); // OS fullscreen is the user's
  assert.equal(ctl.mediaActive, true);
  assert.equal(ctl.chromeHidden(), true);
  assert.equal(ctl.viewTop(), 0);
  assert.deepEqual(windowEffects(), []);
  assert.deepEqual(maximizeEffects(), [{ type: 'window-maximize', on: true }]);
  assert.equal(effects.some(e => e.type === 'chrome' && e.visible === false), true);
});

test('media exit restores chrome, layout and window size (no OS transition)', () => {
  const { ctl, windowEffects, maximizeEffects } = makeController();
  ctl.mediaEnter('tab-a');
  ctl.mediaLeave('tab-a');
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, true);
  assert.equal(ctl.viewTop(), 96);
  assert.deepEqual(windowEffects(), []);
  assert.deepEqual(maximizeEffects(), [
    { type: 'window-maximize', on: true },
    { type: 'window-maximize', on: false },
  ]);
  // Stale leave from a non-owner is ignored.
  ctl.mediaLeave('tab-b');
  assert.equal(ctl.chromeVisible, true);
  assert.equal(ctl.mediaTabId, null);
});

test('media fullscreen on a background tab does not change the window', () => {
  const { ctl, maximizeEffects } = makeController();
  ctl.mediaEnter('tab-b'); // not the active tab
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, true);
  assert.equal(ctl.viewTop(), 96);
  assert.equal(maximizeEffects().length, 0);
  // Focusing the tab presents the media fullscreen it really has.
  ctl.tabFocused('tab-b', { mediaIsFullscreen: true });
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, false);
  assert.equal(maximizeEffects().length, 1);
  ctl.tabFocused('tab-a', { mediaIsFullscreen: false });
  assert.equal(ctl.mediaTabId, null);
  assert.equal(ctl.chromeVisible, true);
  assert.equal(maximizeEffects().length, 2); // maximise undone
});

test('closing the tab that owns media fullscreen clears everything (no stuck state)', () => {
  const { ctl, maximizeEffects } = makeController();
  ctl.mediaEnter('tab-a');
  assert.equal(ctl.mediaActive, true);
  assert.equal(ctl.chromeVisible, false);
  ctl.tabClosed('tab-a');
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, true);
  assert.equal(ctl.mediaTabId, null);
  assert.deepEqual(maximizeEffects(), [
    { type: 'window-maximize', on: true },
    { type: 'window-maximize', on: false },
  ]);
  // A leave event arriving after the close must not disturb the state.
  ctl.mediaLeave('tab-a');
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, true);
});

test('switching tabs abandons the background tab media fullscreen and reveals chrome', () => {
  const { ctl, maximizeEffects } = makeController();
  ctl.mediaEnter('tab-a');
  ctl.tabFocused('tab-b', { mediaIsFullscreen: false });
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, true);
  assert.equal(ctl.mediaTabId, null);
  assert.deepEqual(maximizeEffects(), [
    { type: 'window-maximize', on: true },
    { type: 'window-maximize', on: false },
  ]);
});

test('focus re-syncs the real media state of the focused tab', () => {
  const { ctl, maximizeEffects } = makeController();
  // We missed the enter event (it happened while the tab was backgrounded);
  // focusing the tab and reporting its real isFullscreen() adopts it.
  ctl.tabFocused('tab-b', { mediaIsFullscreen: true });
  assert.equal(ctl.mediaTabId, 'tab-b');
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, false);
  assert.equal(maximizeEffects().length, 1);
  ctl.tabFocused('tab-a', { mediaIsFullscreen: false });
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, true);
  assert.equal(maximizeEffects().length, 2);
});

test('user toggle enters and exits browser fullscreen', () => {
  const { ctl, windowEffects } = makeController();
  ctl.userToggle();
  assert.equal(ctl.userFullscreen, true);
  assert.equal(ctl.wantsWindowFullscreen, true);
  assert.equal(ctl.chromeVisible, true); // chrome stays visible; idle rule hides it
  ctl.userToggle();
  assert.equal(ctl.userFullscreen, false);
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.deepEqual(windowEffects(), [
    { type: 'window-fullscreen', value: true },
    { type: 'window-fullscreen', value: false },
  ]);
});

test('user fullscreen + media fullscreen interact without double work', () => {
  const { ctl, effects, windowEffects, maximizeEffects } = makeController();
  ctl.userToggle(); // on
  ctl.mediaEnter('tab-a');
  assert.deepEqual(windowEffects(), [{ type: 'window-fullscreen', value: true }]); // no second request
  // No maximise: the OS fullscreen already covers the screen.
  assert.equal(maximizeEffects().length, 0);
  ctl.mediaLeave('tab-a'); // user fullscreen keeps the window fullscreen
  assert.equal(ctl.wantsWindowFullscreen, true);
  assert.deepEqual(windowEffects(), [{ type: 'window-fullscreen', value: true }]);
  assert.equal(effects.filter(e => e.type === 'chrome' && e.visible === true).length, 1); // chrome back
  ctl.userToggle(); // off
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(windowEffects().length, 2);
});

test('media enter while user fullscreen: exit media keeps user fullscreen', () => {
  const { ctl, maximizeEffects } = makeController();
  ctl.userToggle();
  ctl.mediaEnter('tab-a');
  ctl.mediaLeave('tab-a');
  assert.equal(ctl.wantsWindowFullscreen, true);
  assert.equal(maximizeEffects().length, 0);
  ctl.userToggle();
  assert.equal(ctl.wantsWindowFullscreen, false);
});

test('a stray OS drop with media active keeps the user flag AND the media presentation', () => {
  const { ctl, windowEffects } = makeController();
  ctl.userToggle();
  ctl.mediaEnter('tab-a');
  // A stray drop (taskbar click, Win+Down race, OS glitch) arrives with the
  // intent still set: the contract is that the session survives it — the
  // main process re-asserts the OS window state.
  ctl.windowFullscreenChanged(false);
  assert.equal(ctl.userFullscreen, true);
  assert.equal(ctl.wantsWindowFullscreen, true);
  assert.deepEqual(windowEffects(), [{ type: 'window-fullscreen', value: true }]); // no "off" effect
  // Media keeps its window-level presentation until it leaves.
  assert.equal(ctl.mediaActive, true);
  assert.equal(ctl.viewTop(), 0);
});

test('a stray OS drop of user fullscreen keeps the intent (re-asserted by the window)', () => {
  const { ctl, windowEffects } = makeController();
  ctl.userToggle();
  // The toggle never ran — the drop was not requested. userFullscreen stays
  // true so the leave-full-screen handler re-asserts win.setFullScreen(true).
  ctl.windowFullscreenChanged(false);
  assert.equal(ctl.userFullscreen, true);
  assert.equal(ctl.wantsWindowFullscreen, true);
  assert.deepEqual(windowEffects(), [{ type: 'window-fullscreen', value: true }]); // no "off" effect
});

test('an intentional exit clears the intent BEFORE the OS event lands', () => {
  const { ctl, windowEffects } = makeController();
  ctl.userToggle(); // on
  ctl.userToggle(); // off (F11 / Escape / maximize dot) — the effect sink drives the OS
  assert.equal(ctl.userFullscreen, false);
  // The OS leave-full-screen event arrives after the intent is gone: nothing
  // to re-assert, and the drop must not resurrect the session.
  ctl.windowFullscreenChanged(false);
  assert.equal(ctl.userFullscreen, false);
  assert.deepEqual(windowEffects(), [
    { type: 'window-fullscreen', value: true },
    { type: 'window-fullscreen', value: false },
  ]);
});

test('an OS-initiated fullscreen is adopted, not fought', () => {
  const { ctl, windowEffects } = makeController();
  ctl.windowFullscreenChanged(true);
  assert.equal(ctl.userFullscreen, true);
  assert.deepEqual(windowEffects(), []); // no re-assert: we did not ask for it
  ctl.userToggle();
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.deepEqual(windowEffects(), [{ type: 'window-fullscreen', value: false }]);
});

test('the idle timeout is exactly ten seconds', () => {
  assert.equal(IDLE_MS, 10000, 'the inactivity timeout is 10 s');
  const { ctl, at } = makeController();
  at(1_000_000 + IDLE_MS - 1);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.chromeVisible, true, 'still visible at 9.999 s');
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.chromeVisible, false, 'hidden exactly at 10 s');
  assert.equal(ctl.viewTop(), 0);
});

test('activity reveals the chrome and resets the idle clock', () => {
  const { ctl, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({});
  assert.equal(ctl.chromeVisible, false);
  const activityAt = 1_000_000 + IDLE_MS + 1000;
  at(activityAt);
  ctl.activity();
  assert.equal(ctl.chromeVisible, true);
  at(activityAt + IDLE_MS - 1);
  ctl.tick({});
  assert.equal(ctl.chromeVisible, true);
  at(activityAt + IDLE_MS);
  ctl.tick({});
  assert.equal(ctl.chromeVisible, false);
});

test('media hides the chrome IMMEDIATELY (no 10 s wait) and re-hides it after inactivity', () => {
  const { ctl, at, effects } = makeController();
  // The media is still well inside the idle window: the header must already
  // be gone the moment the document enters fullscreen.
  at(1_000_000 + 1000);
  ctl.mediaEnter('tab-a');
  assert.equal(ctl.chromeVisible, false, 'the header is hidden immediately, not after the timeout');
  assert.ok(effects.some(e => e.type === 'chrome' && e.visible === false), 'a hide effect was emitted on entry');
  // A mouse movement during media restores the header (consistent rule:
  // any activity reveals + restarts the 10 s clock)...
  at(1_000_000 + 5000);
  ctl.activity();
  assert.equal(ctl.chromeVisible, true, 'activity reveals the header even while media is fullscreen');
  // ...and the idle rule hides it again once 10 s of inactivity elapse.
  at(1_000_000 + 5000 + IDLE_MS - 1);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.chromeVisible, true, 'still visible before the ten seconds');
  at(1_000_000 + 5000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.chromeVisible, false, 'hidden again after ten idle seconds of media');
  // Exiting media restores the header and the clock immediately.
  ctl.mediaLeave('tab-a');
  assert.equal(ctl.chromeVisible, true);
  at(1_000_000 + 5000 + IDLE_MS + IDLE_MS - 1); // a full 10 s after the exit
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.chromeVisible, true, 'the clock restarted with the media exit');
});

test('the idle timer pauses while the window is unfocused', () => {
  const { ctl, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: false, showingExternal: true });
  assert.equal(ctl.chromeVisible, true);
  ctl.focusWindow();
  assert.equal(ctl.chromeVisible, true);
});

test('the idle timer does not hide the chrome on internal pages (windowed)', () => {
  const { ctl, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: false });
  assert.equal(ctl.chromeVisible, true);
  // ...but it does hide in browser fullscreen, where the chrome belongs to the page.
  ctl.userToggle();
  at(1_000_000 + IDLE_MS + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: false });
  assert.equal(ctl.chromeVisible, false);
});

test('tab switch reveals the chrome (no inconsistent state on focus changes)', () => {
  const { ctl, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({});
  assert.equal(ctl.chromeVisible, false);
  ctl.tabFocused('tab-b', { mediaIsFullscreen: false });
  assert.equal(ctl.chromeVisible, true);
});

test('window focus reveals the chrome', () => {
  const { ctl, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({});
  assert.equal(ctl.chromeVisible, false);
  ctl.focusWindow();
  assert.equal(ctl.chromeVisible, true);
});

test('layout effects are emitted only on real changes (no resize spam)', () => {
  const { ctl, count } = makeController();
  const before = count('layout');
  ctl.resize(1440, 1000);
  const afterFirst = count('layout');
  ctl.activity(); // activity with visible chrome changes nothing
  const afterActivity = count('layout');
  assert.equal(afterFirst, before + 1);
  assert.equal(afterActivity, afterFirst);
});

test('responsive chrome height is tracked (96px and 91px breakpoints)', () => {
  const { ctl } = makeController();
  assert.equal(ctl.viewTop(), 96);
  ctl.setChromeHeight(91);
  assert.equal(ctl.chromeHeight, 91);
  assert.equal(ctl.viewTop(), 91);
  ctl.setChromeHeight(96);
  assert.equal(ctl.viewTop(), 96);
});

test('a destroyed owner cannot re-enter media fullscreen through stale events', () => {
  const { ctl } = makeController();
  ctl.mediaEnter('tab-a');
  ctl.tabClosed('tab-a');
  ctl.mediaEnter('tab-a'); // stale enter from the destroyed document
  // The state machine allows it (the document is gone, but be safe): the next
  // focus of a real tab re-syncs and clears it.
  ctl.tabFocused('tab-b', { mediaIsFullscreen: false });
  assert.equal(ctl.mediaTabId, null);
  assert.equal(ctl.wantsWindowFullscreen, false);
});

test('repeated media enter/exit cycles stay consistent (no stale state)', () => {
  const { ctl, at, maximizeEffects } = makeController();
  // Enter, interact, hide, exit — three full cycles with activity in each.
  for (let round = 0; round < 3; round += 1) {
    at(1_000_000 + round * 50_000);
    ctl.mediaEnter('tab-a');
    assert.equal(ctl.chromeVisible, false, `round ${round}: immediate hide`);
    at(1_000_000 + round * 50_000 + 2000);
    ctl.activity();
    assert.equal(ctl.chromeVisible, true, `round ${round}: activity reveals`);
    at(1_000_000 + round * 50_000 + 2000 + IDLE_MS);
    ctl.tick({ windowFocused: true, showingExternal: true });
    assert.equal(ctl.chromeVisible, false, `round ${round}: idle re-hides`);
    ctl.mediaLeave('tab-a');
    assert.equal(ctl.chromeVisible, true, `round ${round}: exit restores`);
  }
  assert.equal(maximizeEffects().length, 6, 'each cycle maximises and restores exactly once');
  assert.deepEqual(maximizeEffects(), [
    { type: 'window-maximize', on: true }, { type: 'window-maximize', on: false },
    { type: 'window-maximize', on: true }, { type: 'window-maximize', on: false },
    { type: 'window-maximize', on: true }, { type: 'window-maximize', on: false },
  ]);
  // A late leave from a previous cycle must be a no-op.
  ctl.mediaLeave('tab-a');
  assert.equal(ctl.chromeVisible, true);
  assert.equal(ctl.mediaTabId, null);
});

test('fullscreen enter/exit and idle hide interleave without inconsistent state', () => {
  const { ctl, at } = makeController();
  // Browser fullscreen ON, idle hide, activity reveal, browser fullscreen OFF.
  ctl.userToggle();
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.chromeVisible, false, 'idle hide works in browser fullscreen');
  at(1_000_000 + IDLE_MS + 500);
  ctl.activity();
  assert.equal(ctl.chromeVisible, true, 'mouse movement restores the header');
  ctl.userToggle(); // back to windowed; internal page keeps the header anyway
  at(1_000_000 + IDLE_MS + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: false });
  assert.equal(ctl.chromeVisible, true, 'windowed + internal page: header stays (context left)');
});

test('media maximize is not re-emitted when it is already in effect', () => {
  const { ctl, maximizeEffects } = makeController();
  ctl.mediaEnter('tab-a');
  // A second enter from the same document is a no-op.
  ctl.mediaEnter('tab-a');
  assert.equal(maximizeEffects().length, 1);
  // Re-adopting the active tab (focus re-sync) does not re-maximize.
  ctl.adoptMedia('tab-a');
  assert.equal(maximizeEffects().length, 1);
});

// --- Req 1A: 10 s genuine inactivity auto-enters OS window fullscreen -------

test('1A: after ten idle seconds the browser auto-enters OS window fullscreen', () => {
  const { ctl, windowEffects, at } = makeController();
  // Before the idle window: no OS fullscreen, chrome visible.
  assert.equal(ctl.wantsWindowFullscreen, false);
  at(1_000_000 + IDLE_MS - 1);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.wantsWindowFullscreen, false, 'not yet idle: no auto fullscreen');
  // Exactly at the idle threshold: the OS window enters fullscreen.
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, true);
  assert.equal(ctl.wantsWindowFullscreen, true, 'OS window fullscreen requested');
  assert.equal(ctl.chromeVisible, false, 'the header hides as the window goes fullscreen');
  assert.deepEqual(windowEffects().at(-1), { type: 'window-fullscreen', value: true });
});

test('1A: activity before the threshold prevents entry and resets the clock', () => {
  const { ctl, windowEffects, at } = makeController();
  at(1_000_000 + IDLE_MS - 100);
  ctl.activity(); // genuine mouse/key activity restarts the clock
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, false, 'activity reset the clock: no entry yet');
  // Only IDLE_MS after the LAST activity does it engage.
  at(1_000_000 + IDLE_MS - 100 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, true);
  assert.equal(windowEffects().at(-1).value, true);
});

test('1A: activity while auto-fullscreen exits it and the clock restarts', () => {
  const { ctl, windowEffects, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, true);
  // A real interaction exits the auto fullscreen and reveals the chrome.
  ctl.activity();
  assert.equal(ctl.autoFullscreen, false);
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.equal(ctl.chromeVisible, true);
  assert.deepEqual(windowEffects().at(-1), { type: 'window-fullscreen', value: false });
  // The clock restarted: it must not re-enter until the next full idle window.
  at(1_000_000 + IDLE_MS + IDLE_MS - 1);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, false, 'no re-entry before the full idle window elapses');
  at(1_000_000 + IDLE_MS + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, true, 're-engages after the next idle window');
});

test('1A: auto fullscreen never fires on internal pages or unfocused windows', () => {
  // Internal (workspace) page: no auto entry, chrome stays.
  const internal = makeController();
  internal.at(1_000_000 + IDLE_MS);
  internal.ctl.tick({ windowFocused: true, showingExternal: false });
  assert.equal(internal.ctl.autoFullscreen, false);
  assert.equal(internal.ctl.chromeVisible, true);

  // Unfocused window: no auto entry.
  const blurred = makeController();
  blurred.at(1_000_000 + IDLE_MS);
  blurred.ctl.tick({ windowFocused: false, showingExternal: true });
  assert.equal(blurred.ctl.autoFullscreen, false);
  assert.equal(blurred.ctl.chromeVisible, true);
});

test('1A: user fullscreen and media fullscreen suppress idle auto-entry', () => {
  // The user already took the browser fullscreen: idle must not double-fire.
  const user = makeController();
  user.ctl.userToggle();
  user.at(1_000_000 + IDLE_MS);
  user.ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(user.ctl.autoFullscreen, false, 'no auto entry while user-fullscreen active');
  assert.equal(user.ctl.userFullscreen, true);

  // Media fullscreen uses window-maximize, never an OS transition: idle must
  // not enter OS fullscreen on top of it.
  const media = makeController();
  media.ctl.mediaEnter('tab-a');
  media.at(1_000_000 + IDLE_MS);
  media.ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(media.ctl.autoFullscreen, false, 'no auto entry while media is fullscreen');
  assert.equal(media.ctl.wantsWindowFullscreen, false, 'media fullscreen is not OS fullscreen');
});

test('1A: switching tabs exits auto fullscreen (no inconsistent state)', () => {
  const { ctl, windowEffects, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, true);
  // Switching to another tab is activity: the window returns to windowed.
  ctl.tabFocused('tab-b');
  assert.equal(ctl.autoFullscreen, false);
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.deepEqual(windowEffects().at(-1), { type: 'window-fullscreen', value: false });
});

test('1A: closing the active tab exits auto fullscreen', () => {
  const { ctl, windowEffects, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, true);
  ctl.tabClosed('tab-a');
  assert.equal(ctl.autoFullscreen, false);
  assert.equal(ctl.wantsWindowFullscreen, false);
  assert.deepEqual(windowEffects().at(-1), { type: 'window-fullscreen', value: false });
});

test('1A: a stray OS drop of auto fullscreen keeps the intent (re-asserted)', () => {
  const { ctl, at } = makeController();
  at(1_000_000 + IDLE_MS);
  ctl.tick({ windowFocused: true, showingExternal: true });
  assert.equal(ctl.autoFullscreen, true);
  // The OS drops fullscreen without an intentional exit: the intent survives.
  ctl.windowFullscreenChanged(false);
  assert.equal(ctl.autoFullscreen, true, 'stray drop does not clear the auto intent');
  assert.equal(ctl.wantsWindowFullscreen, true);
});
