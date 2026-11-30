'use strict';

// ---------------------------------------------------------------------------
// ChromiumCore fullscreen + chrome-visibility state machine.
//
// Pure module (no Electron imports) so every transition can be unit tested in
// plain Node. The main process is the only writer; it forwards input events
// (media enter/leave, user toggle, focus, close, resize, activity, idle ticks)
// and applies the emitted effects (set the OS window fullscreen, show/hide the
// chrome, re-lay-out the WebContentsViews).
//
// Two independent fullscreen modes coexist:
//   - Browser fullscreen: the user explicitly took the window fullscreen
//     (F11 / maximize dot / OS shortcut). This is the ONLY thing that puts
//     the OS window into native fullscreen.
//   - Media fullscreen: a page's element is in the HTML fullscreen state,
//     owned by the tab whose document entered it. This is window-level:
//     the WebContentsView is laid out over the entire window and the chrome
//     is hidden. The document's fullscreen element already fills the
//     contents viewport, so no OS transition is needed. Deliberately NOT
//     routed through win.setFullScreen: layering an OS transition on top of
//     an active document-fullscreen makes Chromium tear the element down
//     (spurious leave-html-full-screen), which is why media fullscreen used
//     to appear broken or flash back out.
//
// Chrome visibility (the inactivity auto-hide) has ONE owner — this state
// machine — and ONE rule set, applied identically on macOS and Windows:
//
//   * The header is visible by default.
//   * ANY activity (mouse movement, click, key, wheel, window focus, tab
//     switch) reveals the header immediately and restarts the inactivity
//     clock — including while media is playing in fullscreen.
//   * Exactly IDLE_MS (10 s) after the last activity the header hides:
//       - in the hide context: the window is focused and an external page or
//         browser (window) fullscreen is on screen, or
//       - while media is fullscreen: the header was hidden immediately when
//         the media entered; after any reveal it hides again once the 10 s
//         elapse.
//   * When media exits, the header comes back and the clock restarts.
//
// The previous implementation let the renderer hide the header on its own
// (a second source of truth) and never revealed the chrome while media was
// active, which is what produced the "sometimes disappears, sometimes stays"
// behaviour and the 7 s instead of 10 s timeout.
// ---------------------------------------------------------------------------

const IDLE_MS = 10000;

class FullscreenController {
  constructor(options = {}) {
    this.idleMs = options.idleMs ?? IDLE_MS;
    this.chromeHeight = options.chromeHeight ?? 96;
    this._now = options.now || (() => Date.now());
    this._listeners = new Set();

    this.userFullscreen = false;
    this.autoFullscreen = false;
    this.mediaTabId = null;
    this.chromeVisible = true;
    this.activeTabId = options.activeTabId ?? null;
    this._lastActivityAt = this._now();
    this._windowFocused = options.windowFocused ?? true;
    this._showingExternal = options.showingExternal ?? false;
    this._size = { width: options.width || 0, height: options.height || 0 };
    this._mediaMaximized = false;
  }

  onEffect(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(effect) {
    for (const fn of this._listeners) {
      try { fn(effect); } catch { /* an effect sink must never kill the state machine */ }
    }
  }

  /** The OS window should be in native fullscreen when the user took the
   *  browser fullscreen OR the idle auto-entry engaged. Media fullscreen is
   *  deliberately NOT OS fullscreen: it maximises the window so the chrome
   *  can return on top of it (`window-maximize`). Three distinct kinds of
   *  fullscreen are coordinated here:
   *   - browser fullscreen  — `userFullscreen` (F11 / maximize dot / OS shortcut)
   *   - idle auto fullscreen — `autoFullscreen` (10 s of genuine inactivity)
   *   - media-element fullscreen — `mediaActive` (window-maximize, NOT OS)
   * Returning true here means "this tick must make the OS window fullscreen". */
  get wantsWindowFullscreen() {
    return this.userFullscreen || this.autoFullscreen;
  }

  get mediaActive() {
    return this.mediaTabId !== null && this.mediaTabId === this.activeTabId;
  }

  /** Chrome is off-screen only while this state machine says so. The
   *  renderer must not add its own hide rule: one source of truth keeps the
   *  CSS (header) and the view layout (page top) from ever disagreeing. */
  chromeHidden() {
    return !this.chromeVisible;
  }

  viewTop() {
    return this.chromeHidden() ? 0 : this.chromeHeight;
  }

  /** The chrome may auto-hide only where the header belongs to the page:
   *  the window is focused AND an external page is on screen OR the window is
   *  (or is about to become) fullscreen — user, idle-auto, or media. Internal
   *  (workspace) pages and unfocused windows keep the header. */
  autoHideAllowed() {
    return this._windowFocused && (this._showingExternal || this.wantsWindowFullscreen || this.mediaActive);
  }

  // ------------------------------------------------------------------ state

  /** Any user interaction in the window or a page — including while media is
   *  fullscreen: the header comes back, any idle auto-fullscreen is exited,
   *  and the inactivity clock restarts (so it can re-engage after the next
   *  idle window). */
  activity() {
    this._lastActivityAt = this._now();
    if (this.autoFullscreen && !this.userFullscreen) {
      this.autoFullscreen = false;
      this._emit({ type: 'window-fullscreen', value: false });
    }
    if (!this.chromeVisible) {
      this.chromeVisible = true;
      this._emit({ type: 'chrome', visible: true, reason: 'activity' });
      this._emit({ type: 'layout' });
    }
  }

  /** Idle-timer tick, driven by the main process (every ~250 ms). Two jobs:
   *   1. Idle auto-entry: exactly IDLE_MS (10 s) after the last activity, with
   *      a focused window and an external page on screen and no media/user
   *      fullscreen already active, the BROWSER enters OS window fullscreen
   *      (the page occupies the screen, the chrome hides). Any subsequent
   *      activity exits it and the clock restarts, so it re-engages after the
   *      next idle window.
   *   2. Chrome auto-hide: in the hide context the header hides exactly
   *      IDLE_MS after the last activity — immediately on media entry, or
   *      once idle in (user/auto) fullscreen.
   * There is exactly one clock and one entry path: no competing timers. */
  tick({ windowFocused, showingExternal, cursorMoved = false } = {}) {
    if (windowFocused !== undefined) this._windowFocused = windowFocused;
    if (showingExternal !== undefined) this._showingExternal = showingExternal;
    if (cursorMoved) this._lastActivityAt = this._now();
    const idle = this._now() - this._lastActivityAt >= this.idleMs;

    // (1) Idle auto-entry into OS window fullscreen. Guarded so it never
    //     fires while the user already took the browser fullscreen, while
    //     media is fullscreen (that uses window-maximize, not an OS
    //     transition), or while already auto-fullscreen (idempotent).
    if (idle && !this.autoFullscreen && !this.userFullscreen && !this.mediaActive &&
        this._windowFocused && this._showingExternal) {
      this.autoFullscreen = true;
      this.chromeVisible = false;
      this._emit({ type: 'window-fullscreen', value: true });
      this._emit({ type: 'chrome', visible: false, reason: 'idle-auto' });
      this._emit({ type: 'layout' });
      return;
    }

    // (2) Chrome auto-hide exactly IDLE_MS after the last activity.
    if (this.chromeVisible && idle && (this.mediaActive || this.autoHideAllowed())) {
      this.chromeVisible = false;
      // 'idle-media': the media already hid the chrome on entry; this is a
      // re-hide after an activity-based reveal. 'idle': the plain 10 s rule
      // (focused window, external page on screen, or fullscreen already on).
      this._emit({ type: 'chrome', visible: false, reason: this.mediaActive ? 'idle-media' : 'idle' });
      this._emit({ type: 'layout' });
    }
  }

  focusWindow() {
    this._windowFocused = true;
    this.activity();
  }

  blurWindow() {
    this._windowFocused = false;
  }

  /** The measured height of the React browser header (responsive CSS). */
  setChromeHeight(px) {
    const height = Math.round(px);
    if (height > 0 && height !== this.chromeHeight) {
      this.chromeHeight = height;
      this._emit({ type: 'layout' });
    }
  }

  /** The window content size changed (OS resize, fullscreen animation, display change). */
  resize(width, height) {
    this._size = { width, height };
    this._emit({ type: 'layout' });
  }

  get layoutSize() {
    return this._size || { width: 0, height: 0 };
  }

  // ------------------------------------------------------------------ input

  /** A tab's document entered the HTML fullscreen state. The header hides
   *  IMMEDIATELY (the "media is playing in fullscreen" rule) — and, for a
   *  background tab, the presentation is deferred until the tab is focused. */
  mediaEnter(tabId) {
    this._adoptMedia(tabId);
  }

  /** A tab's document left the HTML fullscreen state (Esc, API, navigation, close). */
  mediaLeave(tabId) {
    if (this.mediaTabId !== tabId) return;
    this.mediaTabId = null;
    if (this._mediaMaximized) {
      this._mediaMaximized = false;
      this._emit({ type: 'window-maximize', on: false });
    }
    if (!this.chromeVisible) {
      this.chromeVisible = true;
      this._emit({ type: 'chrome', visible: true, reason: 'media-leave' });
    }
    this._lastActivityAt = this._now();
    this._emit({ type: 'layout' });
  }

  /** The user toggled browser (window) fullscreen: maximize dot, F11, OS shortcut.
   *  Taking over clears any idle auto-fullscreen so the two never fight. */
  userToggle() {
    const before = this._wants();
    this.userFullscreen = !this.userFullscreen;
    if (this.userFullscreen) this.autoFullscreen = false;
    this._lastActivityAt = this._now();
    this._maybeEmitWindow(before);
    this._emit({ type: 'layout' });
  }

  /** Request a specific user-fullscreen value (e.g. Escape while user-fullscreen). */
  setUserFullscreen(value) {
    if (this.userFullscreen === value) return;
    const before = this._wants();
    this.userFullscreen = value;
    if (value) this.autoFullscreen = false;
    this._lastActivityAt = this._now();
    this._maybeEmitWindow(before);
    this._emit({ type: 'layout' });
  }

  /** A different tab became active. `mediaIsFullscreen` is the real
   *  webContents.isFullscreen() of the focused tab (source of truth).
   *  Switching tabs is activity: any idle auto-fullscreen is exited so the
   *  window returns to a consistent, windowed state. */
  tabFocused(tabId, { mediaIsFullscreen = false } = {}) {
    const previousActive = this.activeTabId;
    this.activeTabId = tabId;
    this._lastActivityAt = this._now();
    if (this.autoFullscreen) {
      this.autoFullscreen = false;
      this._emit({ type: 'window-fullscreen', value: false });
    }
    // A hidden tab's media fullscreen is abandoned when we look away; the real
    // state of the focused tab is re-synced below.
    if (this.mediaTabId !== null && this.mediaTabId !== tabId) this._abandonMedia();
    if (mediaIsFullscreen) this._adoptMedia(tabId);
    if (!this.chromeVisible && !this.mediaActive) {
      this.chromeVisible = true;
      this._emit({ type: 'chrome', visible: true, reason: 'tab-focus' });
    }
    this._emit({ type: 'layout' });
    return previousActive;
  }

  /** The focused tab actually reports HTML fullscreen (we missed the event). */
  adoptMedia(tabId) {
    this._adoptMedia(tabId);
  }

  _adoptMedia(tabId) {
    this.mediaTabId = tabId;
    if (tabId !== this.activeTabId) return; // background: presented when focused
    // Media fullscreen is window-level (maximize), not an OS transition: if an
    // idle auto-fullscreen was active, hand the presentation over to media and
    // drop the OS fullscreen so the two never fight.
    if (this.autoFullscreen && !this.userFullscreen) {
      this.autoFullscreen = false;
      this._emit({ type: 'window-fullscreen', value: false });
    }
    if (this.chromeVisible) {
      // Media is playing in fullscreen: the header goes away NOW, without
      // waiting for the inactivity timeout.
      this.chromeVisible = false;
      this._emit({ type: 'chrome', visible: false, reason: 'media-enter' });
    }
    this._lastActivityAt = this._now();
    if (!this.userFullscreen && !this._mediaMaximized) {
      // Window-level media fullscreen: grow the window so the document's
      // fullscreen element can cover the screen. No OS transition — those
      // race with the active fullscreen element and tore it down.
      this._mediaMaximized = true;
      this._emit({ type: 'window-maximize', on: true });
    }
    this._emit({ type: 'layout' });
  }

  /** Abandon media fullscreen owned by a tab we are no longer looking at
   *  (hidden tabs don't keep the window maximized). */
  _abandonMedia() {
    this.mediaTabId = null;
    if (this._mediaMaximized) {
      this._mediaMaximized = false;
      this._emit({ type: 'window-maximize', on: false });
    }
  }

  /** A tab was closed. If it owned the media fullscreen, clear it: this is the
   *  transition that used to leave the app stuck in fullscreen. */
  tabClosed(tabId) {
    let changed = false;
    if (this.mediaTabId === tabId) {
      this.mediaTabId = null;
      changed = true;
      if (this._mediaMaximized) {
        this._mediaMaximized = false;
        this._emit({ type: 'window-maximize', on: false });
      }
    }
    if (changed && !this.chromeVisible) {
      this.chromeVisible = true;
      this._emit({ type: 'chrome', visible: true, reason: 'tab-closed' });
    }
    if (this.activeTabId === tabId) this.activeTabId = null;
    this._lastActivityAt = this._now();
    // Closing the active tab is activity: an idle auto-fullscreen must not
    // linger with no tab to present.
    if (this.autoFullscreen) {
      this.autoFullscreen = false;
      this._emit({ type: 'window-fullscreen', value: false });
    }
    if (changed) this._emit({ type: 'layout' });
  }

  /** The OS told us the window entered/left native fullscreen. Reconcile:
   *  - OS entered on its own (user shortcut) -> adopt it;
   *  - OS dropped it while we still want it -> STRAY drop, keep the intent.
   *
   *  An intentional exit (F11 / Escape / maximize dot / the media session
   *  ending) always goes through userToggle() or setUserFullscreen(false)
   *  FIRST — those clear userFullscreen and emit the window effect before
   *  the OS transition completes, so by the time this event lands
   *  userFullscreen is already false and nothing happens. A drop that still
   *  finds userFullscreen true was never requested (taskbar click, Win+Down
   *  race, OS glitch) — the field contract is that the window stays in
   *  fullscreen until the session intentionally ends, so the intent is kept
   *  and the main process re-asserts the OS state (see the leave-full-screen
   *  handler and the re-assertion timer). */
  windowFullscreenChanged(actual) {
    if (actual && !this.userFullscreen) {
      // The OS entered fullscreen. If we requested it (user or idle-auto),
      // the intent flag is already set; an unsolicited OS entry (user
      // shortcut) is adopted as a user session.
      if (!this.autoFullscreen) this.userFullscreen = true;
      return;
    }
    if (!actual && this.wantsWindowFullscreen) {
      return; // stray drop: keep the intent, the window is re-asserted
    }
  }

  // ------------------------------------------------------------------ impl

  _wants() {
    return this.userFullscreen || this.autoFullscreen;
  }

  _maybeEmitWindow(before) {
    const after = this._wants();
    if (after !== before) this._emit({ type: 'window-fullscreen', value: after });
  }
}

module.exports = { FullscreenController, IDLE_MS };
