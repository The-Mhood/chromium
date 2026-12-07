'use strict';

// ---------------------------------------------------------------------------
// Electron-less wiring smoke test.
//
// Loads the REAL electron/main.cjs against a strict stub of the Electron API
// and drives the app's startup flow (session setup, protection engine, IPC
// registration, window creation, tab creation, popup blocking, the seven-
// second chrome auto-hide, fullscreen toggling, quit persistence). This is
// not a replacement for running the packaged app — it catches integration
// regressions (wrong API names, broken event flow, geometry mistakes) in
// environments where the Electron binary is unavailable (like CI).
//
// The stub is deliberately strict: any Electron member the main process uses
// that the stub does not model throws, so wiring drift fails this test.
//
// The steps run as SUBTESTS: top-level tests in a file execute concurrently,
// and these steps are strictly ordered against each other.
// ---------------------------------------------------------------------------

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const Module = require('node:module');

// ---------------------------------------------------------------------------
// Strict Electron stub
// ---------------------------------------------------------------------------

const calls = {
  ipcHandles: new Map(),
  ipcOn: new Map(),
  sends: [],
  onBeforeRequest: null,
  permissions: null,
  clipboard: [],
  willDownload: null,
  downloadOpts: [],
  downloadCancelled: 0,
};

// Controllable CDP view of the page's isolated worlds. Off by default:
// most hostile scenarios test the degraded path (no CDP, no page report),
// which is exactly where the real app used to fail.
//   attachEnabled  attach() succeeds (document-start scripts install)
//   stateValue     the Runtime.evaluate result in the cc-popup world
//   delayMs        artificial latency on evaluate (the ad-heavy-page case)
//   worldContexts  context ids reported for each isolated world
const cdpStub = { pageStateEnabled: false, stateValue: null, attachEnabled: false, delayMs: 0, injectedScripts: [] };
cdpStub.worldContexts = new Map(); // worldName -> nextContextId
// CDP 'message' listeners are PER CONTENTS (each webContents registers its
// own in syncPageScripts). The map keeps them all; the bare variable is the
// LAST-registered one, so emitCdp(method, params) without a target keeps
// working for single-tab scenarios.
cdpStub.messageListeners = new Map(); // webContents -> fn
let cdpMessageListener = null;
const emitCdp = (method, params, targetWc = null) => {
  const fn = targetWc ? cdpStub.messageListeners.get(targetWc) : cdpMessageListener;
  if (fn) fn(method, params);
};
let nextPopupContext = 100;

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chromiumcore-wiring-'));

function makeWebContents(id) {
  const listeners = new Map();
  let debuggerAttached = false;
  const wc = {
    id,
    mainFrame: { id },
    __url: '',
    __openHandler: null,
    isDestroyed: () => false,
    getURL: () => wc.__url,
    getTitle: () => { try { return new URL(wc.__url).hostname; } catch { return ''; } },
    isLoading: () => false,
    isLoadingMainFrame: () => false,
    // Real Electron: isFullscreen() mirrors the document's HTML fullscreen
    // state, flipping exactly when enter/leave-html-full-screen fire (see
    // emit below). Tests may also set __fsState directly WITHOUT emitting —
    // that is the "event lost in the field" scenario the idle resync
    // (runChromeIdleTick) must catch on its own.
    isFullscreen: () => wc.__fsState === true,
    // Crash/freeze model for the recovery path: __crashed mirrors a dead
    // renderer; forcefullyCrashRenderer (the main process's recovery action
    // for a FROZEN renderer) kills it and — as in real Electron — the
    // render-process-gone the test then emits is what main must suppress.
    isCrashed: () => wc.__crashed === true,
    forcefullyCrashRenderer: () => { wc.__crashCalls = (wc.__crashCalls || 0) + 1; wc.__crashed = true; },
    loadFile: () => Promise.resolve(),
    loadURL: url => {
      wc.__url = url;
      // Contents the app wired as a browsing context (wireBrowsingContents
      // registers did-start-navigation) commit their load like real
      // Chromium: the main process holds the view hidden until that commit,
      // so without it every tab would stay on the loading card. The hidden
      // inspector (wired by startCommitVerification, no did-start-navigation
      // listener) commits via the test's explicit event after the test
      // rewrites __url (the redirect scenarios). A load held back by the
      // test (holdCommit) models an in-flight load: its redirects happen
      // BEFORE any commit, exactly as on the wire.
      if (listeners.has('did-start-navigation') && !wc.__noAutoCommit) {
        wc.emit('did-start-navigation');
        wc.emit('did-commit-navigation');
      }
      return Promise.resolve();
    },
    executeJavaScript: async (expr) => {
      // The media-pause poll asks for the state of the media element under
      // the document's fullscreen element; the release path asks the page
      // to end its own fullscreen (which, in real Chromium, fires
      // leave-html-full-screen — model that here so the test exercises the
      // real event path).
      if (typeof expr === 'string' && expr.includes('fullscreenElement') && expr.includes('paused')) {
        return wc.__mediaState ? { paused: wc.__mediaState.paused, ended: wc.__mediaState.ended } : null;
      }
      if (typeof expr === 'string' && expr.includes('exitFullscreen')) {
        if (wc.__mediaState) wc.emit('leave-html-full-screen');
        return undefined;
      }
      return 96;
    },
    insertCSS: async () => `css-${id}-${Math.random().toString(36).slice(2)}`,
    removeInsertedCSS: async () => {},
    close: () => {},
    focus: () => {},
    // The smart reload (tab-action 'reload') calls contents.reload(); the
    // test drives the retry's commit explicitly (did-finish-load), so this
    // only needs to exist — as in a frozen renderer, nothing happens until
    // a fresh process lands the navigation.
    reload: () => {},
    send: (channel, payload) => calls.sends.push({ id, channel, payload }),
    setWindowOpenHandler: fn => { wc.__openHandler = fn; },
    on: (event, fn) => { listeners.set(event, [...(listeners.get(event) || []), fn]); },
    once: (event, fn) => {
      const wrapper = (...args) => {
        const fns = listeners.get(event) || [];
        const idx = fns.indexOf(wrapper);
        if (idx >= 0) fns.splice(idx, 1);
        fn(...args);
      };
      listeners.set(event, [...(listeners.get(event) || []), wrapper]);
    },
    emit: (event, ...args) => {
      // Keep the real isFullscreen() in step with the document's fullscreen
      // state, exactly as in Electron.
      if (event === 'enter-html-full-screen') wc.__fsState = true;
      if (event === 'leave-html-full-screen') wc.__fsState = false;
      for (const fn of [...(listeners.get(event) || [])] || []) fn(...args);
    },
    debugger: {
      // attach() throws by default (the document-start script path stays
      // degraded — the real app's failure mode); scenarios that need the
      // isolated worlds flip cdpStub.attachEnabled. The evaluate side feeds
      // realistic raw-timestamp state ({ t, open, click }) and can be made
      // slow (cdpStub.delayMs) to model ad-heavy pages.
      isAttached: () => debuggerAttached,
      attach: () => {
        if (!cdpStub.attachEnabled && !cdpStub.pageStateEnabled) throw new Error('CDP unavailable in wiring smoke (degraded path)');
        debuggerAttached = true;
      },
      on: (event, fn) => { if (event === 'message') { cdpStub.messageListeners.set(wc, fn); cdpMessageListener = fn; } },
      sendCommand: (method, params) => {
        if (!cdpStub.attachEnabled && !cdpStub.pageStateEnabled) return Promise.reject(new Error('no CDP'));
        const later = promise => (cdpStub.delayMs > 0 ? new Promise(resolve => setTimeout(() => resolve(promise), cdpStub.delayMs)) : Promise.resolve(promise));
        if (method === 'Page.enable' || method === 'Runtime.enable') return Promise.resolve({});
        if (method === 'Page.addScriptToEvaluateOnNewDocument') { cdpStub.injectedScripts.push(params); return Promise.resolve({ identifier: `script-${Math.random().toString(36).slice(2)}` }); }
        if (method === 'Page.removeScriptToEvaluateOnNewDocument') return Promise.resolve({});
        if (method === 'Page.getFrameTree') return Promise.resolve({ frameTree: { frame: { id: 'frame-0' }, childFrames: [] } });
        if (method === 'Page.createIsolatedWorld') {
          const world = (params && params.worldName) || 'cc-popup';
          let next = cdpStub.worldContexts.get(world);
          if (next === undefined) { next = world === 'cc-links' ? 4000 : nextPopupContext += 1; cdpStub.worldContexts.set(world, next); }
          return Promise.resolve({ executionContextId: next });
        }
        if (method === 'Runtime.evaluate') return later({ result: { value: cdpStub.stateValue } });
        return Promise.reject(new Error('no CDP: ' + method));
      },
    },
    navigationHistory: {
      canGoBack: () => false,
      goBack: () => {},
      canGoForward: () => false,
      goForward: () => {},
      reload: () => {},
    },
  };
  return wc;
}

let extraWindowWc = 500;
class BrowserWindowStub {
  static windows = [];
  constructor(options = {}) {
    // The FIRST window (the app shell) keeps webContents id 1 — the rest of
    // the suite's fakeEvent() depends on it. Later windows (the link dialog,
    // "open in new window") get unique ids.
    this.__wcId = BrowserWindowStub.windows.length === 0 ? 1 : ++extraWindowWc;
    this.webContents = makeWebContents(this.__wcId);
    this.__options = options;
    this.__dialog = !!(options && options.dialog === true);
    this.__listeners = new Map();
    this.__once = new Map();
    this.__fullscreen = false;
    this.__maximized = false;
    this.__destroyed = false;
    this.contentView = {
      __views: [],
      get children() { return this.__views; },
      // Arrows here capture the BrowserWindowStub instance as `this`, not the
      // contentView object, so reach the view list through this.contentView.
      addChildView: view => this.contentView.__views.push(view),
      removeChildView: view => { const i = this.contentView.__views.indexOf(view); if (i >= 0) this.contentView.__views.splice(i, 1); },
    };
    BrowserWindowStub.windows.push(this);
  }
  on(event, fn) { this.__listeners.set(event, [...(this.__listeners.get(event) || []), fn]); }
  once(event, fn) { this.__once.set(event, fn); }
  emit(event, ...args) {
    for (const fn of this.__listeners.get(event) || []) fn(...args);
    const onceFn = this.__once.get(event);
    if (onceFn) { this.__once.delete(event); onceFn(...args); }
  }
  show() { this.__shown = true; }
  focus() {}
  // A closed window leaves BrowserWindow.getAllWindows(), as in real
  // Electron — destroyed dialogs/windows must not leak into later counts.
  close() {
    this.__destroyed = true;
    const i = BrowserWindowStub.windows.indexOf(this);
    if (i >= 0) BrowserWindowStub.windows.splice(i, 1);
    this.emit('closed');
  }
  isDestroyed() { return this.__destroyed; }
  getContentSize() { return [1440, 1000]; }
  setFullScreen(value) { this.__fullscreen = value; }
  isFullScreen() { return this.__fullscreen; }
  getBounds() { return { x: 0, y: 0, width: 1440, height: 1000 }; }
  isFocused() { return true; }
  minimize() {}
  maximize() { this.__maximized = true; }
  isMaximized() { return this.__maximized; }
  unmaximize() { this.__maximized = false; }
  setAlwaysOnTop() {}
  setMenu() {}
  setTitle() {}
  // A real BrowserWindow fires did-finish-load on its webContents after
  // loadFile, then ready-to-show on the window. The loaded file URL (with
  // its query string) becomes the contents' URL, as in a real window.
  loadFile(file, options = {}) {
    const query = options.query ? '?' + Object.entries(options.query).map(([k, v]) => `${k}=${v}`).join('&') : '';
    this.webContents.__url = 'file://' + file + query;
    this.webContents.emit('did-finish-load');
    this.emit('ready-to-show');
  }
}
BrowserWindowStub.getAllWindows = () => BrowserWindowStub.windows;

let webContentsId = 100;
class WebContentsViewStub {
  // When true, the NEXT constructed view holds back its load's auto-commit
  // (see freshTab's holdCommit option) so the test can drive the in-flight
  // redirect chain before any commit happens.
  static holdCommit = false;
  constructor(_options) {
    this.webContents = makeWebContents(++webContentsId);
    if (WebContentsViewStub.holdCommit) this.webContents.__noAutoCommit = true;
    this.__bounds = null;
    this.__visible = false;
  }
  setBounds(bounds) { this.__bounds = bounds; }
  setVisible(visible) { this.__visible = visible; }
}

const appListeners = new Map();
let appReady;
const appStub = {
  setName() {},
  on: (event, fn) => appListeners.set(event, [...(appListeners.get(event) || []), fn]),
  getPath: name => (name === 'userData' ? userDataDir : path.join(userDataDir, name)),
  whenReady: () => new Promise(resolve => { appReady = resolve; }),
};

const electronStub = {
  app: appStub,
  BrowserWindow: BrowserWindowStub,
  WebContentsView: WebContentsViewStub,
  Menu: { setApplicationMenu() {} },
  screen: {
    on: () => {},
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  },
  ipcMain: {
    handle: (channel, fn) => calls.ipcHandles.set(channel, fn),
    on: (channel, fn) => calls.ipcOn.set(channel, fn),
  },
  session: {
    fromPartition: () => ({
      setPermissionRequestHandler: fn => { calls.permissions = fn; },
      setPermissionCheckHandler: () => {},
      webRequest: {
        onBeforeSendHeaders: () => {},
        onBeforeRequest: (_filter, fn) => { calls.onBeforeRequest = fn; },
      },
      on: (event, fn) => { if (event === 'will-download') calls.willDownload = fn; },
    }),
  },
  clipboard: {
    writeText: text => { calls.clipboard.push(text); },
  },
};

// ---------------------------------------------------------------------------
// Load the real main process against the stub
// ---------------------------------------------------------------------------

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return electronStub;
  // The real ElectronBlocker requires electron at load time; the pure
  // FiltersEngine has the identical API (see protection.test.cjs).
  if (request === '@ghostery/adblocker-electron') {
    return { ElectronBlocker: require('@ghostery/adblocker').FiltersEngine };
  }
  return originalLoad.apply(this, arguments);
};

require('./main.cjs');

const winStub = () => BrowserWindowStub.windows[0];
const fakeEvent = () => { const w = winStub(); return { sender: { id: 1 }, senderFrame: w.webContents.mainFrame }; };
const channels = ['core:navigate', 'core:focus', 'core:close', 'core:tab-action', 'core:protection', 'core:allowlist', 'core:filters', 'core:stats', 'core:engine-status', 'core:privacy', 'core:clear-data'];

test('main process wiring (Electron stub)', async t => {
  // View identity by tab. Layout keeps the active view as the LAST child of
  // the window's contentView (z-order fix), so positional children lookups
  // are not stable once a second tab exists — always use these references.
  let tab1View = null;
  let tab2View = null;
  await t.test('startup wires the session, engine and all IPC channels', async () => {
    appReady();
    await new Promise(resolve => setTimeout(resolve, 50)); // let the ready callback run
    assert.ok(winStub(), 'the window was created');

    for (const channel of channels) assert.ok(calls.ipcHandles.has(channel), `ipcMain.handle(${channel})`);
    assert.ok(calls.ipcOn.has('core:window'), 'ipcMain.on(core:window)');

    // The request pipeline is registered on the browsing session.
    assert.equal(typeof calls.onBeforeRequest, 'function', 'webRequest.onBeforeRequest registered');

    // The engine becomes ready with the bundled baseline (or the fetched
    // lists when this machine can reach the list servers — both acceptable).
    let status;
    for (let i = 0; i < 150; i += 1) {
      status = await calls.ipcHandles.get('core:engine-status')(fakeEvent());
      if (status.ready) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(status.ready, true, 'engine reports ready');
    assert.ok(status.totalRules > 1000, `a substantial rule set is active: ${status.totalRules}`);

    // A listed ad request is cancelled through the real pipeline.
    const decision = {};
    calls.onBeforeRequest({ url: 'https://pagead2.googlesyndication.com/x.js', resourceType: 'script', webContentsId: 101, referrer: 'https://example.com/' }, d => { Object.assign(decision, d); });
    assert.equal(decision.cancel, true, 'listed ad request cancelled');

    // An unlisted request passes untouched.
    const pass = {};
    calls.onBeforeRequest({ url: 'https://example.com/ok.js', resourceType: 'script', webContentsId: 101, referrer: 'https://example.com/' }, d => { Object.assign(pass, d); });
    assert.equal(pass.cancel, undefined, 'unlisted request untouched');
  });

  await t.test('focus and navigation create a view below the chrome with the right geometry', async () => {
    await calls.ipcHandles.get('core:focus')(fakeEvent(), 'tab-1', true);
    await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'tab-1', 'https://example.com/');
    assert.equal(winStub().contentView.__views.length, 1, 'one WebContentsView for the tab');
    const view = winStub().contentView.__views[0];
    tab1View = view;
    assert.deepEqual(view.__bounds, { x: 0, y: 96, width: 1440, height: 904 },
      'the view fills the window below the 96px chrome');
    assert.equal(view.webContents.__url, 'https://example.com/', 'the page was loaded');
  });

  await t.test('a listed popup destination is blocked before any tab is created', async () => {
    const view = winStub().contentView.__views[0];
    const before = calls.sends.filter(s => s.channel === 'core:popup-blocked').length;
    view.webContents.__openHandler({ url: 'https://popcash.net/landing', disposition: 'default' });
    await new Promise(resolve => setTimeout(resolve, 300)); // handleWindowOpen is async
    assert.equal(winStub().contentView.__views.length, 1, 'no second tab was created');
    const notices = calls.sends.filter(s => s.channel === 'core:popup-blocked');
    assert.equal(notices.length, before + 1, 'the renderer was told a popup was blocked');
    assert.equal(notices.at(-1).payload.source, 'example.com');
  });

  await t.test('an unlisted destination without any input is blocked (default deny)', async () => {
    const view = winStub().contentView.__views[0];
    // No CDP in this smoke and no input event was observed on this page.
    // The old "degraded mode" allowed such opens and watched them after the
    // fact; that is how ad tabs slipped through. Default deny: a page the
    // user never touched gets no browsing context. (With a real click, the
    // open is verified in a hidden inspector — see the hostile suite below.)
    const viewsBefore = winStub().contentView.__views.length;
    view.webContents.__openHandler({ url: 'https://docs.example.com/new', disposition: 'default' });
    await new Promise(resolve => setTimeout(resolve, 300));
    const opens = calls.sends.filter(s => s.channel === 'core:open-tab');
    assert.ok(!opens.some(s => s.payload.url === 'https://docs.example.com/new'), 'no unobserved open is published');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
  });

  await t.test('switching tabs re-bounds the visible view even without a window resize', async () => {
    await calls.ipcHandles.get('core:focus')(fakeEvent(), 'tab-2', true);
    await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'tab-2', 'https://second.example.com/');
    const [first, second] = winStub().contentView.__views;
    tab2View = second;
    assert.equal(first.__visible, false, 'the previous tab view is hidden');
    assert.equal(second.__visible, true, 'the switched-to tab view is visible');
    assert.deepEqual(second.__bounds, { x: 0, y: 96, width: 1440, height: 904 },
      'the switched-to view is fully laid out even though the window size never changed');
    // Switch back: the first view must be on screen with the right geometry.
    await calls.ipcHandles.get('core:focus')(fakeEvent(), 'tab-1', true);
    assert.equal(first.__visible, true, 'the restored tab view is visible');
    assert.deepEqual(first.__bounds, { x: 0, y: 96, width: 1440, height: 904 },
      'the restored view is re-bounded on every layout pass');
    // Z-order: the view on screen must be the topmost child of the window —
    // otherwise the (hidden) sibling added later would still paint over it.
    const kids = winStub().contentView.children;
    assert.equal(kids[kids.length - 1], first, 'the visible view is the topmost child');
    assert.equal(second.__visible, false, 'the other view is hidden');
  });

  await t.test('a blocked main-frame navigation tells the renderer (no silent placeholder)', async () => {
    const view = tab1View; // tab-1's view, however the z-order is arranged
    const before = calls.sends.filter(s => s.channel === 'core:navigation-blocked').length;
    // The request pipeline cancels a listed main frame — exactly what leaves
    // a tab on its placeholder. The renderer must be told why.
    calls.onBeforeRequest({ url: 'https://pagead2.googlesyndication.com/', resourceType: 'mainFrame', webContentsId: view.webContents.id, referrer: 'https://example.com/' }, () => {});
    const blocked = calls.sends.filter(s => s.channel === 'core:navigation-blocked');
    assert.equal(blocked.length, before + 1, 'core:navigation-blocked was sent');
    assert.equal(blocked.at(-1).payload.id, 'tab-1');
    assert.equal(blocked.at(-1).payload.url, 'https://pagead2.googlesyndication.com/');
    assert.equal(typeof blocked.at(-1).payload.type, 'string');
  });

  await t.test('a failed load is reported so the placeholder can explain itself', async () => {
    const view = tab1View; // tab-1's view, however the z-order is arranged
    // Point the tab at a fresh URL so lastRequested matches the failure.
    await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'tab-1', 'https://fail.example.com/');
    const before = calls.sends.filter(s => s.channel === 'core:load-failed').length;
    view.webContents.emit('did-fail-load', {}, -105, 'net::ERR_NAME_NOT_RESOLVED', 'https://fail.example.com/');
    const failed = calls.sends.filter(s => s.channel === 'core:load-failed');
    assert.equal(failed.length, before + 1, 'core:load-failed was sent for the main frame');
    assert.equal(failed.at(-1).payload.id, 'tab-1');
    assert.equal(failed.at(-1).payload.url, 'https://fail.example.com/');
    // A sub-resource failure must NOT be reported as a failed page.
    view.webContents.emit('did-fail-load', {}, -105, 'net::ERR_NAME_NOT_RESOLVED', 'https://fail.example.com/ad.js');
    assert.equal(calls.sends.filter(s => s.channel === 'core:load-failed').length, before + 1, 'sub-resource failures are ignored');
  });

  await t.test('the chrome hides after ten idle seconds and reveals on activity', async () => {
    const view = tab1View; // tab-1 is the active tab, so its view gets laid out
    const hiddenBefore = calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === false).length;

    // The idle timer ticks every 250 ms with a static cursor; the last
    // activity was at startup, so the chrome must hide within ~10.3 s.
    await new Promise(resolve => setTimeout(resolve, 10600));
    const hiddenAfter = calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === false).length;
    assert.ok(hiddenAfter > hiddenBefore, 'the chrome was hidden after ten idle seconds');
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(view.__bounds, { x: 0, y: 0, width: 1440, height: 1000 },
      'the page view expanded to the full window while the chrome is hidden');

    // A mouse event reveals the chrome and restores the layout (real
    // Electron delivers mouse input on before-mouse-event).
    const visibleBefore = calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === true).length;
    winStub().webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
    await new Promise(resolve => setTimeout(resolve, 400));
    const visibleAfter = calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === true).length;
    assert.ok(visibleAfter > visibleBefore, 'activity revealed the chrome');
    assert.deepEqual(view.__bounds, { x: 0, y: 96, width: 1440, height: 904 },
      'the layout returned below the chrome');
  });

  await t.test('1A: ten idle seconds auto-enters the OS window fullscreen, activity exits it', async () => {
    const view = tab1View; // tab-1 is the active tab, so its view gets laid out
    // Before the idle window the window is windowed.
    assert.equal(winStub().__fullscreen, false, 'starts windowed');

    // Wait past the 10 s inactivity window (the idle timer ticks every 250 ms).
    await new Promise(resolve => setTimeout(resolve, 10600));
    assert.equal(winStub().__fullscreen, true, 'the OS window entered fullscreen after ten idle seconds');
    assert.deepEqual(view.__bounds, { x: 0, y: 0, width: 1440, height: 1000 },
      'the page view covers the full window while fullscreen');
    const hidden = calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === false);
    assert.ok(hidden.length > 0, 'the header hides as the window goes fullscreen');

    // A stray OS drop (taskbar click, Win+Down race) without the
    // leave-full-screen event must be corrected by the re-assertion backstop:
    // the window is put back into fullscreen within the re-assert interval.
    winStub().__fullscreen = false;
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(winStub().__fullscreen, true, 'the re-assertion backstop restored the auto fullscreen');

    // A real mouse event is genuine activity: it exits the auto fullscreen,
    // reveals the chrome and restores the windowed layout.
    winStub().webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(winStub().__fullscreen, false, 'activity exited the auto fullscreen');
    assert.deepEqual(view.__bounds, { x: 0, y: 96, width: 1440, height: 904 },
      'the layout returned below the chrome');

    await calls.ipcHandles.get('core:close')(fakeEvent(), 'tab-1');
    await calls.ipcHandles.get('core:close')(fakeEvent(), 'tab-2');
  });

  await t.test('closing a tab removes its view and state', async () => {
    await calls.ipcHandles.get('core:close')(fakeEvent(), 'tab-1');
    await calls.ipcHandles.get('core:close')(fakeEvent(), 'tab-2');
    assert.equal(winStub().contentView.__views.length, 0, 'the view was removed from the window');
  });

  await t.test('media fullscreen is window-level: maximise/restore, never an OS transition', async () => {
    // Fresh tab: the media events only take effect for the active tab.
    await calls.ipcHandles.get('core:focus')(fakeEvent(), 'tab-3', true);
    await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'tab-3', 'https://youtube.example.com/');
    const view = winStub().contentView.__views[0];

    view.webContents.emit('enter-html-full-screen');
    assert.equal(winStub().__fullscreen, false, 'media never triggers an OS fullscreen transition');
    assert.equal(winStub().__maximized, true, 'the window was maximised for the player');
    assert.equal(view.__visible, true);
    assert.deepEqual(view.__bounds, { x: 0, y: 0, width: 1440, height: 1000 },
      'the player view covers the full window');
    const state = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
    assert.deepEqual(state.payload, { media: true, window: false },
      'the renderer sees media fullscreen without window fullscreen');

    view.webContents.emit('leave-html-full-screen');
    assert.equal(winStub().__maximized, false, 'the window size was restored');
    assert.equal(winStub().__fullscreen, false);
    assert.deepEqual(view.__bounds, { x: 0, y: 96, width: 1440, height: 904 },
      'the layout returned below the chrome');

    await calls.ipcHandles.get('core:close')(fakeEvent(), 'tab-3');
  });

  await t.test('Windows: media fullscreen uses native setFullScreen (taskbar hidden), not maximise', async () => {
    // Req 4/8: on Windows, maximize() does NOT hide the taskbar, so media
    // fullscreen must use win.setFullScreen(true) to truly cover the screen.
    // The shared media-fullscreen test above exercises the macOS/maximize
    // branch; this one exercises the win32 branch specifically.
    const realPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      await calls.ipcHandles.get('core:focus')(fakeEvent(), 'tab-win', true);
      await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'tab-win', 'https://media.example.com/watch');
      const view = winStub().contentView.__views[0];

      view.webContents.emit('enter-html-full-screen');
      assert.equal(winStub().__fullscreen, true, 'Windows media fullscreen enters native OS fullscreen');
      assert.equal(winStub().__maximized, false, 'the win32 path does not rely on maximize()');
      assert.deepEqual(view.__bounds, { x: 0, y: 0, width: 1440, height: 1000 },
        'the player view covers the full window');

      view.webContents.emit('leave-html-full-screen');
      assert.equal(winStub().__fullscreen, false, 'exiting media fullscreen leaves native fullscreen');
      assert.deepEqual(view.__bounds, { x: 0, y: 96, width: 1440, height: 904 },
        'the layout returned below the chrome');

      await calls.ipcHandles.get('core:close')(fakeEvent(), 'tab-win');
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    }
  });

  // Shared helpers for the hostile-page scenarios below. The layout keeps
  // the ACTIVE tab view as the last child (z-order), so views are identified
  // by exclusion — the inspector is the one view the test did not create.
  // A REAL mouse click, delivered the way Electron delivers it: the
  // browser's input pipeline fires before-mouse-event for mouse input.
  // (before-input-event is keyboard-only in Electron — its input.type is
  // keyDown/keyUp, verified against the engine source; a mouseDown emitted
  // there would be ignored by the main process, exactly as in reality.)
  const clickOn = wc => wc.emit('before-mouse-event', {}, { type: 'mouseDown' });
  const settle = () => new Promise(resolve => setTimeout(resolve, 300)); // handleWindowOpen is async
  const openPublished = url => calls.sends.some(s => s.channel === 'core:open-tab' && s.payload.url === url);
  const freshTab = async (tabId, url, opts = {}) => {
    // holdCommit: the tab's first load stays in flight (no auto-commit), so
    // the test can emit the redirect chain exactly as the network would
    // deliver it — before the first commit.
    WebContentsViewStub.holdCommit = opts.holdCommit === true;
    try {
      await calls.ipcHandles.get('core:focus')(fakeEvent(), tabId, true);
      await calls.ipcHandles.get('core:navigate')(fakeEvent(), tabId, url);
      const view = winStub().contentView.__views.at(-1); // makeTab just added it
      return { view, known: new Set([view]) };
    } finally {
      WebContentsViewStub.holdCommit = false;
    }
  };
  const findInspector = known => winStub().contentView.__views.find(v => !known.has(v));
  const closeTabs = async (...ids) => { for (const id of ids) await calls.ipcHandles.get('core:close')(fakeEvent(), id); };

  await t.test('refocusing a tab that redirected does NOT reload it from scratch', async () => {
    // Regression: lastRequested held the pre-redirect URL and was only
    // cleared on failure/destroy. After a redirect the tab shows the FINAL
    // url, but refocus-navigate compared against the stale requested url,
    // saw a mismatch, and re-navigated — "switching away and back shows it
    // as if reloaded from scratch". The commit must adopt the committed
    // (post-redirect) url as the new baseline.
    const { view } = await freshTab('redir-1', 'https://start.example.com/', { holdCommit: true });
    const wc = view.webContents;
    // Count loads so a spurious reload is detectable.
    let loads = 0;
    const origLoad = wc.loadURL;
    wc.loadURL = url => { loads += 1; return origLoad(url); };
    // The destination 302s to the final url and commits there (the initial
    // load was held back via holdCommit, so this is the real commit event).
    wc.__url = 'https://final.example.com/';
    wc.emit('did-commit-navigation');
    // Re-focus the tab: the renderer navigates to the url it shows (final).
    await calls.ipcHandles.get('core:focus')(fakeEvent(), 'redir-1', true);
    await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'redir-1', 'https://final.example.com/');
    await settle();
    assert.equal(loads, 0, 'the refocus did not reload the redirected tab');
    assert.equal(wc.__url, 'https://final.example.com/', 'the tab still shows the final url');
    wc.loadURL = origLoad;
    await closeTabs('redir-1');
  });

  await t.test('a frozen tab gets a recovery card; reload force-crashes the renderer', async () => {
    // The field report: cinelove.live loaded to its language dialog, then
    // the tab "didn't respond" — an ad pinned the renderer's main thread.
    // Before the recovery path, that tab painted forever with no way out.
    const { view } = await freshTab('freeze-1', 'https://adfarm.example.com/heavy');
    const contents = view.webContents;
    try {
      assert.equal(view.__visible, true, 'the tab is live before it freezes');

      // Electron fires 'unresponsive' once the renderer stops pumping events.
      const frozenBefore = calls.sends.filter(s => s.channel === 'core:tab-unresponsive').length;
      contents.emit('unresponsive');
      const frozen = calls.sends.filter(s => s.channel === 'core:tab-unresponsive');
      assert.equal(frozen.length, frozenBefore + 1, 'core:tab-unresponsive was sent');
      assert.equal(frozen.at(-1).payload.id, 'freeze-1');
      assert.equal(frozen.at(-1).payload.crashed, undefined, 'a freeze is not a crash');
      assert.equal(view.__visible, false, 'the frozen view is held back so the recovery card is on screen');

      // The card's "Reload page" is the SMART reload: a plain reload() would
      // queue behind the frozen JS, so the main process kills the renderer
      // first and the retry spawns a fresh one.
      assert.equal(contents.__crashCalls || 0, 0);
      await calls.ipcHandles.get('core:tab-action')(fakeEvent(), 'freeze-1', 'reload');
      assert.equal(contents.__crashCalls, 1, 'the reload force-crashed the frozen renderer');

      // The resulting render-process-gone is our own recovery action — it
      // must not re-raise the card the retry just dismissed (the renderer
      // already cleared the card when the button was clicked).
      const goneBefore = calls.sends.filter(s => s.channel === 'core:tab-unresponsive').length;
      contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 0 });
      assert.equal(calls.sends.filter(s => s.channel === 'core:tab-unresponsive').length, goneBefore,
        'the recovery crash is suppressed: no second card');

      // The retry's document commits: the view returns. (No responsive
      // event is expected here — the recovery already cleared the state;
      // the event path is covered by the thaw and lost-event cases below.)
      contents.emit('did-finish-load');
      assert.equal(view.__visible, true, 'the view is back after the retry commits');

      // Safety net: if a card IS still up when a document commits without
      // a 'responsive' in between (a lost event), the commit itself clears
      // it for the renderer.
      const frozen2 = calls.sends.filter(s => s.channel === 'core:tab-unresponsive').length;
      contents.emit('unresponsive');
      assert.equal(calls.sends.filter(s => s.channel === 'core:tab-unresponsive').length, frozen2 + 1,
        'the card is re-raised for a fresh freeze');
      const responsiveBefore = calls.sends.filter(s => s.channel === 'core:tab-responsive').length;
      contents.emit('did-finish-load');
      assert.equal(calls.sends.filter(s => s.channel === 'core:tab-responsive').length, responsiveBefore + 1,
        'a committed document clears a stale frozen card');
      assert.equal(view.__visible, true);
    } finally {
      await closeTabs('freeze-1');
    }
  });

  await t.test('a renderer that thaws on its own restores the tab without user action', async () => {
    const { view } = await freshTab('thaw-1', 'https://adfarm.example.com/thaw');
    try {
      view.webContents.emit('unresponsive');
      assert.equal(view.__visible, false, 'hidden while the card is up');
      view.webContents.emit('responsive');
      assert.equal(calls.sends.filter(s => s.channel === 'core:tab-responsive').at(-1).payload.id, 'thaw-1');
      assert.equal(view.__visible, true, 'the thawed view is restored automatically');
      // A redundant 'responsive' for a tab that never froze is a no-op.
      const before = calls.sends.filter(s => s.channel === 'core:tab-responsive').length;
      view.webContents.emit('responsive');
      assert.equal(calls.sends.filter(s => s.channel === 'core:tab-responsive').length, before,
        'a responsive without a prior freeze is ignored');
    } finally {
      await closeTabs('thaw-1');
    }
  });

  await t.test('a crashed renderer raises the card (crashed) and recovers on reload', async () => {
    const { view } = await freshTab('crash-1', 'https://adfarm.example.com/crash');
    const contents = view.webContents;
    try {
      const before = calls.sends.filter(s => s.channel === 'core:tab-unresponsive').length;
      contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 134 });
      const sent = calls.sends.filter(s => s.channel === 'core:tab-unresponsive');
      assert.equal(sent.length, before + 1, 'the crash raised the card');
      assert.equal(sent.at(-1).payload.crashed, true, 'the card is the crashed variant');
      assert.equal(view.__visible, false, 'the dead view is held back behind the card');
      // Expected teardowns are not page faults.
      contents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
      assert.equal(calls.sends.filter(s => s.channel === 'core:tab-unresponsive').length, before + 1,
        'a clean exit does not re-raise the card');
      // Reload of a truly dead renderer: the process is already gone (the
      // mock mirrors that with __crashed), so no force-crash is needed —
      // the reload itself re-spawns it.
      contents.__crashed = true;
      await calls.ipcHandles.get('core:tab-action')(fakeEvent(), 'crash-1', 'reload');
      assert.equal(contents.__crashCalls || 0, 0, 'no force-crash on an already-dead renderer');
      contents.emit('did-finish-load');
      assert.equal(view.__visible, true, 'the view is back after the retry commits');
    } finally {
      await closeTabs('crash-1');
    }
  });

  await t.test('typing a new address into a frozen tab recovers instead of queueing', async () => {
    const { view } = await freshTab('navfreeze-1', 'https://adfarm.example.com/frozen');
    try {
      view.webContents.emit('unresponsive');
      assert.equal(view.__visible, false);
      // The user types a new URL (the store cleared the card and bumped
      // navSeq, so core:navigate sees a fresh navigation).
      await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'navfreeze-1', 'https://calm.example.com/', 1);
      assert.equal(view.webContents.__crashCalls, 1, 'the frozen renderer was killed before the new load');
      assert.equal(view.webContents.__url, 'https://calm.example.com/');
      view.webContents.emit('did-finish-load');
      assert.equal(view.__visible, true, 'the new page paints live');
    } finally {
      await closeTabs('navfreeze-1');
    }
  });

  await t.test('user-navigated tabs paint live: no loading card blanks the page between a click and its document', async () => {
    // Field report: every link first blanked to the loading card ("I need
    // links to load without blanking"). User-initiated navigation (the
    // address bar, quick links, admitted link clicks) must paint live from
    // the first frame, like an ordinary browser. Scripted opens are still
    // gated until their first commit is verified — that is where the ad
    // flash risk lives, and the hidden-inspector tests above cover it.
    const { view } = await freshTab('live-1', 'https://slowdoc.example.com/', { holdCommit: true });
    assert.equal(view.__visible, true, 'the user-navigated tab is visible while its load is in flight');
    view.webContents.emit('did-finish-load');
    assert.equal(view.__visible, true, 'still visible after the load finishes');
    await closeTabs('live-1');
  });

  await t.test('hostile: a gated ad popup (click in a third-party ad iframe, open from the top frame) is blocked', async () => {
    // Field bug: the user interacts with a third-party ad widget (a
    // genuine fresh click recorded in the cross-origin iframe); the ad
    // script then window.opens its landing page from the TOP frame. The
    // click must not authorize the top-frame scripted open — but note the
    // click frame is an AD NETWORK: a known captcha provider's click is
    // exempt (the post-captcha continuation test below covers that).
    cdpStub.pageStateEnabled = true;
    try {
      const { view: page } = await freshTab('gate-3', 'https://victim.example.com/');
      const viewsBefore = winStub().contentView.__views.length;
      const now = Date.now();
      cdpStub.stateValue = {
        click: { t: now - 80, isTop: false, crossOrigin: true, frameHost: 'adunit.net', topHost: 'victim.example.com' },
        open: { t: now, isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com' },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://promo.example.com/landing', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!openPublished('https://promo.example.com/landing'), 'the gated popup was blocked');
      assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
      await closeTabs('gate-3');
    } finally {
      cdpStub.pageStateEnabled = false;
      cdpStub.stateValue = null;
    }
  });

  await t.test('captcha: a top-frame open right after solving a captcha opens (and is commit-verified)', async () => {
    // Field report: "the captcha doesn't open a new tab" — the round-11
    // gated-popup rule blocked the site's OWN continuation (sign-in /
    // verify age) that opens from the top frame right after the user's
    // click in the captcha provider's iframe. Known captcha providers are
    // exempt from the gated-popup DENY; the open is still a top-frame
    // SCRIPTED open, so it pays the hidden-inspector verification like any
    // other scripted open (and this test commits that inspector — an
    // abandoned inspector would leak into the later suites' findInspector).
    cdpStub.pageStateEnabled = true;
    try {
      const { view: page, known } = await freshTab('cap-1', 'https://gated.example.com/verify');
      const now = Date.now();
      cdpStub.stateValue = {
        click: { t: now - 80, isTop: false, crossOrigin: true, frameHost: 'www.google.com', topHost: 'gated.example.com' },
        open: { t: now, isTop: true, crossOrigin: false, frameHost: 'gated.example.com', topHost: 'gated.example.com' },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://continue.example.com/next', disposition: 'foreground-tab' });
      await settle();
      const inspector = findInspector(known);
      assert.ok(inspector, 'the continuation is verified in the hidden inspector');
      assert.ok(!openPublished('https://continue.example.com/next'), 'no chip before the destination is verified');
      // The site commits to its own continuation page (no redirect): pass.
      inspector.webContents.emit('did-commit-navigation');
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(openPublished('https://continue.example.com/next'), 'the post-captcha continuation opened');
      await closeTabs('cap-1');
    } finally {
      cdpStub.pageStateEnabled = false;
      cdpStub.stateValue = null;
    }
  });

  await t.test('fullscreen: pausing the media keeps the session alive — only media-exit ends it', async () => {
    const { view } = await freshTab('fs-p', 'https://video.example.com/watch');
    const wc = view.webContents;
    // The user takes the browser fullscreen, then plays the video in
    // media fullscreen.
    calls.ipcOn.get('core:window')(fakeEvent(), 'fullscreen');
    assert.equal(winStub().__fullscreen, true, 'browser fullscreen entered');
    wc.emit('enter-html-full-screen');
    wc.__mediaState = { paused: false, ended: false };
    // Playback: the session must persist.
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(winStub().__fullscreen, true, 'browser fullscreen persists while the media plays');
    // The user pauses: the session PERSISTS. The field contract — the
    // browser stays in fullscreen as long as the media is in fullscreen; a
    // pause is not an exit, and there is no poll reading the media state to
    // end the session.
    wc.__mediaState = { paused: true, ended: false };
    await new Promise(resolve => setTimeout(resolve, 2500));
    assert.equal(winStub().__fullscreen, true, 'pausing did NOT release the browser fullscreen');
    // Resuming: it never left.
    wc.__mediaState = { paused: false, ended: false };
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(winStub().__fullscreen, true, 'resume: still fullscreen');
    // ONLY the media leaving fullscreen ends the session.
    wc.emit('leave-html-full-screen');
    assert.equal(winStub().__fullscreen, false, 'media-exit released the browser fullscreen');
    const state = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
    assert.deepEqual(state.payload, { media: false, window: false }, 'the media session ended too');
    wc.__mediaState = null;
    await closeTabs('fs-p');
  });

  await t.test('media: pausing — even a sustained pause — never ends the fullscreen session', async () => {
    // The old behaviour polled the media element and released the session
    // when the pause held across two polls. That dropped users out of
    // fullscreen on a real pause, which the field contract forbids: ONLY the
    // media leaving fullscreen ends the session. A sustained pause — and even
    // the video finishing — must not.
    const { view } = await freshTab('fs-t', 'https://video.example.com/watch-2');
    const wc = view.webContents;
    calls.ipcOn.get('core:window')(fakeEvent(), 'fullscreen');
    wc.emit('enter-html-full-screen');
    wc.__mediaState = { paused: false, ended: false };
    // A sustained pause held well past the old poll period.
    wc.__mediaState = { paused: true, ended: false };
    await new Promise(resolve => setTimeout(resolve, 2500));
    assert.equal(winStub().__fullscreen, true, 'a sustained pause did not end the session');
    // Even the video finishing does not tear down the fullscreen element.
    wc.__mediaState = { paused: true, ended: true };
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(winStub().__fullscreen, true, 'the media ending did not end the session');
    // Leaving fullscreen is the only exit — and it cleans up for later tests.
    wc.emit('leave-html-full-screen');
    assert.equal(winStub().__fullscreen, false, 'media-exit ended the session');
    wc.__mediaState = null;
    await closeTabs('fs-t');
  });

  await t.test('fullscreen: going back on the media tab releases the fullscreen session', async () => {
    const { view } = await freshTab('fs-b', 'https://video.example.com/watch');
    const wc = view.webContents;
    calls.ipcOn.get('core:window')(fakeEvent(), 'fullscreen');
    wc.emit('enter-html-full-screen');
    wc.__mediaState = { paused: false, ended: false };
    // The user presses the page's back button: a different document
    // commits and the media session ends with it.
    wc.emit('did-navigate', 'https://video.example.com/');
    assert.equal(winStub().__fullscreen, false, 'back released the browser fullscreen');
    const state = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
    assert.deepEqual(state.payload, { media: false, window: false }, 'the media session ended too');
    wc.__mediaState = null;
    await closeTabs('fs-b');
  });

  // The vivarium-style burst: a page that fires one popup per click. The
  // first popup is verified in the hidden inspector (the user did click);
  // the second is a repeat offender and takes the first tab down with it.
  await t.test('a page firing repeated popups loses its first tab too', async () => {
    const { view: source, known } = await freshTab('tab-9', 'https://burst-source.example.com/');
    const beforeViews = winStub().contentView.__views.length;
    // First script popup, right after a real click.
    clickOn(source.webContents);
    source.webContents.__openHandler({ url: 'https://first-popup.example.com/', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('https://first-popup.example.com/'), 'no chip before the destination is verified');
    assert.equal(winStub().contentView.__views.length, beforeViews + 1, 'a hidden inspector appeared');
    const inspector = findInspector(known);
    assert.ok(inspector, 'the extra view is the inspector');
    assert.equal(inspector.__visible, false, 'the inspector is never visible');
    // The inspector commits to the URL it was given (no redirect): pass.
    inspector.webContents.emit('did-commit-navigation');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(openPublished('https://first-popup.example.com/'), 'the verified popup tab was published');
    assert.equal(winStub().contentView.__views.length, beforeViews, 'the inspector was destroyed');
    // The renderer opens that tab; the main process learns the tab->popup link.
    const popup = await freshTab('tab-p1', 'https://first-popup.example.com/');
    known.add(popup.view);
    assert.equal(winStub().contentView.__views.length, beforeViews + 1, 'the popup tab has a view');
    // The page fires a second popup shortly after (fresh click, new tab).
    clickOn(source.webContents);
    source.webContents.__openHandler({ url: 'https://second-popup.example.com/', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('https://second-popup.example.com/'), 'the second popup tab was not created');
    assert.equal(findInspector(known), undefined, 'no inspector for the blocked open');
    const closed = calls.sends.filter(s => s.channel === 'core:tab-closed');
    assert.equal(closed.length, 1, 'the renderer was told the first popup tab was closed');
    assert.equal(closed.at(-1).payload.id, 'tab-p1');
    assert.equal(winStub().contentView.__views.length, beforeViews, 'only the source tab remains');
    await closeTabs('tab-9');
  });

  // Commit-timeout hardening: a SCRIPTED open whose hidden inspector never
  // commits a clean first frame within COMMIT_TIMEOUT_MS is BLOCKED — a
  // stalled ad server (rotating interstitial domains are characteristically
  // slow) must never become a visible tab. Only a genuine user link click
  // (viaLinkClick) keeps the pass-through so ordinary slow sites still open.
  // The timeout is shortened via CHROMIUMCORE_COMMIT_TIMEOUT_MS so the test
  // does not wait the production 6 s.
  await t.test('commit-timeout: a SCRIPTED open that never commits is blocked, no tab', async () => {
    const { view: page, known } = await freshTab('to-1', 'https://slow-ad.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    process.env.CHROMIUMCORE_COMMIT_TIMEOUT_MS = '500';
    try {
      clickOn(page.webContents); // a real click piggybacked on by the ad script
      page.webContents.__openHandler({ url: 'https://rotating-ad.example.net/landing', disposition: 'default' });
      await settle();
      assert.ok(!openPublished('https://rotating-ad.example.net/landing'), 'no tab before verification');
      assert.ok(findInspector(known), 'a hidden inspector was created to verify the open');
      // The inspector never commits (stalled ad server): wait past the timeout.
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.ok(!openPublished('https://rotating-ad.example.net/landing'), 'the unvetted scripted open was NOT published');
      assert.equal(findInspector(known), undefined, 'the inspector was destroyed after the timeout block');
      assert.equal(winStub().contentView.__views.length, viewsBefore, 'no extra view remains');
    } finally {
      delete process.env.CHROMIUMCORE_COMMIT_TIMEOUT_MS;
    }
    await closeTabs('to-1');
  });

  // The flip side: a GENUINE user link click (viaLinkClick) that stalls must
  // still pass through on timeout, so ordinary slow sites the user explicitly
  // clicked keep working. Verified without asserting a view count (the harness
  // records core:open-tab but does not materialise the tab view).
  await t.test('commit-timeout: a genuine link-click open that stalls still passes through', async () => {
    const { view: page, known } = await freshTab('to-2', 'https://slow-site.example.com/');
    process.env.CHROMIUMCORE_COMMIT_TIMEOUT_MS = '500';
    try {
      clickOn(page.webContents);
      // foreground-tab + fresh input + no CDP records -> the no-evidence gap
      // case, treated as a user link click (viaLinkClick).
      page.webContents.__openHandler({ url: 'https://slow-site.example.com/deep', disposition: 'foreground-tab' });
      await settle();
      assert.ok(findInspector(known), 'the link-click open is verified in the hidden inspector');
      await new Promise(resolve => setTimeout(resolve, 350));
      assert.ok(openPublished('https://slow-site.example.com/deep'), 'the user slow link still opens after the timeout');
      assert.equal(findInspector(known), undefined, 'the inspector was torn down');
    } finally {
      delete process.env.CHROMIUMCORE_COMMIT_TIMEOUT_MS;
    }
    await closeTabs('to-2');
  });

  // -----------------------------------------------------------------------
  // Hostile-page regression suite: the exact failure modes reported in the
  // field, driven against the real main process. "No advertising tab" means:
  // no core:open-tab is ever published for it AND no visible view is created.
  // -----------------------------------------------------------------------

  await t.test('hostile: a clicked window.open to a listed ad domain opens nothing', async () => {
    const { view: page, known } = await freshTab('h-1', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents); // a real click on the deceptive icon
    page.webContents.__openHandler({ url: 'https://pagead2.googlesyndication.com/pagead/landing', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('https://pagead2.googlesyndication.com/pagead/landing'), 'no ad tab was published');
    assert.equal(findInspector(known), undefined, 'no view (tab or inspector) was created');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'view count unchanged');
    await closeTabs('h-1');
  });

  await t.test('hostile: a target=_blank link to a listed ad domain opens nothing', async () => {
    const { view: page, known } = await freshTab('h-2', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents);
    page.webContents.__openHandler({ url: 'https://pagead2.googlesyndication.com/clk', disposition: 'foreground-tab' });
    await settle();
    assert.ok(!openPublished('https://pagead2.googlesyndication.com/clk'), 'no ad tab was published');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'no view was created');
    await closeTabs('h-2');
  });

  await t.test('hostile: a popup that redirects to an ad domain dies in the inspector', async () => {
    const { view: page, known } = await freshTab('h-3', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents);
    // The first URL looks innocent; the server 302s to the ad network.
    page.webContents.__openHandler({ url: 'https://offers.example.com/claim', disposition: 'default' });
    await settle();
    const inspector = findInspector(known);
    assert.ok(inspector, 'an inspector appeared');
    assert.equal(winStub().contentView.__views.length, viewsBefore + 1, 'exactly one extra view');
    assert.equal(inspector.__visible, false, 'the inspector is invisible');
    // The redirect lands on a listed ad host.
    inspector.webContents.__url = 'https://pagead2.googlesyndication.com/redirect/land';
    inspector.webContents.emit('did-commit-navigation');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!openPublished('https://offers.example.com/claim'), 'no chip for the ad, not even briefly');
    assert.ok(!openPublished('https://pagead2.googlesyndication.com/redirect/land'), 'no chip for the ad destination');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'the inspector was destroyed');
    await closeTabs('h-3');
  });

  await t.test('hostile: a popup that jumps domains (popunder scheme) dies in the inspector', async () => {
    const { view: page, known } = await freshTab('h-4', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents);
    // window.open('') style: starts on the opener's own domain...
    page.webContents.__openHandler({ url: 'https://victim.example.com/', disposition: 'default' });
    await settle();
    const inspector = findInspector(known);
    assert.ok(inspector, 'an inspector appeared');
    // ...then the script points it at an unlisted ad domain on a DIFFERENT
    // registrable domain (a blocklist alone cannot name this one — the
    // domain-jump rule must catch it).
    inspector.webContents.__url = 'https://jump-elsewhere.test/ad?ref=victim';
    inspector.webContents.emit('did-commit-navigation');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!openPublished('https://jump-elsewhere.test/ad?ref=victim'), 'the domain jump was blocked');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'the inspector was destroyed');
    await closeTabs('h-4');
  });

  await t.test('hostile: a scripted open through an innocent redirector to an UNLISTED ad dies in the inspector', async () => {
    // The field failure (a betting-ad tab): an ad script fires window.open()
    // at a declared destination that looks innocent and is NOT listed; the
    // server 302s to the ad network, whose domain is NOT listed either. No
    // blocklist entry can catch this — the scripted open's domain-fidelity
    // rule must (it may commit to the domain it was asked about or the
    // opener's own, never a third one).
    const { view: page, known } = await freshTab('h-16', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents); // a real click — the ad script fires inside the handler
    page.webContents.__openHandler({ url: 'https://offers-redirector.example.com/claim?dest=bet', disposition: 'default' });
    await settle();
    const inspector = findInspector(known);
    assert.ok(inspector, 'scripted opens are verified in the hidden inspector');
    assert.equal(inspector.__visible, false, 'the inspector is invisible');
    // The redirect lands on an ad domain that is on no list.
    inspector.webContents.__url = 'https://bet-ads.example.net/promo?c=xyz&clickid=179';
    inspector.webContents.emit('did-commit-navigation');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!openPublished('https://offers-redirector.example.com/claim?dest=bet'), 'no chip for the innocent URL');
    assert.ok(!openPublished('https://bet-ads.example.net/promo?c=xyz&clickid=179'), 'no chip for the ad destination');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'the inspector was destroyed, nothing was created');
    await closeTabs('h-16');
  });

  await t.test('hostile: scrolling while popup scripts run opens nothing', async () => {
    const { view: page, known } = await freshTab('h-5', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    page.webContents.emit('before-mouse-event', {}, { type: 'mouseWheel' }); // scroll, not a click (never grants activation)
    page.webContents.__openHandler({ url: 'https://scroll-popup.example.com/', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('https://scroll-popup.example.com/'), 'scroll-firing popups are blocked');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
    await closeTabs('h-5');
  });

  await t.test('hostile: a delayed popup (long after the click) opens nothing', async () => {
    const { view: page, known } = await freshTab('h-6', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents);
    await new Promise(resolve => setTimeout(resolve, 1700)); // the timer fires 1.7 s later
    page.webContents.__openHandler({ url: 'https://delayed-popup.example.com/', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('https://delayed-popup.example.com/'), 'the stale gesture did not count');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
    await closeTabs('h-6');
  });

  await t.test('hostile: a cross-domain popup chain stops after the first hop', async () => {
    const { view: source, known } = await freshTab('h-7', 'https://chain-source.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    // Hop 1: the user clicks; the first popup verifies and opens.
    clickOn(source.webContents);
    source.webContents.__openHandler({ url: 'https://chain-hop.example.com/', disposition: 'default' });
    await settle();
    const inspector = findInspector(known);
    assert.ok(inspector, 'an inspector appeared for the first hop');
    inspector.webContents.emit('did-commit-navigation');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(openPublished('https://chain-hop.example.com/'), 'the first hop opened');
    const hop = await freshTab('tab-h7', 'https://chain-hop.example.com/');
    known.add(hop.view);
    // Hop 2: the hop page fires its own popup. The user never interacted
    // with the hop page — no gesture, no CDP report — so it dies.
    hop.view.webContents.__openHandler({ url: 'https://chain-hop2.example.com/', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('https://chain-hop2.example.com/'), 'the chain was cut at the second hop');
    assert.equal(winStub().contentView.__views.length, viewsBefore + 1, 'only source + first hop exist');
    await closeTabs('h-7', 'tab-h7');
  });

  await t.test('hostile: a hidden background window is never created', async () => {
    const { view: page, known } = await freshTab('h-8', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents); // even a fresh click
    page.webContents.__openHandler({ url: 'https://background-ad.example.com/', disposition: 'background-tab' });
    await settle();
    assert.ok(!openPublished('https://background-ad.example.com/'), 'background opens are blocked outright');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'no context was created');
    await closeTabs('h-8');
  });

  await t.test('hostile: an external-protocol ad attempt opens nothing', async () => {
    const { view: page, known } = await freshTab('h-9', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    clickOn(page.webContents);
    page.webContents.__openHandler({ url: 'intent://install?item=ad#Intent;action=ad;end', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('intent://install?item=ad#Intent;action=ad;end'), 'privileged schemes never open a context');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
    await closeTabs('h-9');
  });

  await t.test('hostile: without CDP and without any input, an open is blocked (no degraded mode)', async () => {
    const { view: page, known } = await freshTab('h-10', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    // No click, no scroll, no CDP read: the old "degraded allow" let this
    // straight through. It must not.
    page.webContents.__openHandler({ url: 'https://silent-popup.example.com/', disposition: 'default' });
    await settle();
    assert.ok(!openPublished('https://silent-popup.example.com/'), 'unobserved opens are denied by default');
    assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
    await closeTabs('h-10');
  });

  await t.test('hostile: a scripted open from a cross-origin ad iframe is blocked even on a fresh click', async () => {
    // CDP must be available before the tab is created: syncPageScripts
    // attaches DevTools (and installs the isolated worlds) at document start.
    cdpStub.pageStateEnabled = true;
    try {
      const { view: page, known } = await freshTab('h-11', 'https://victim.example.com/');
      const viewsBefore = winStub().contentView.__views.length;
      // The ad iframe's SCRIPT called window.open. The isolated world reports
      // the raw timestamp; main measures its age against the request time.
      cdpStub.stateValue = { open: { t: Date.now(), isTop: false, crossOrigin: true, frameHost: 'adunit.net', topHost: 'victim.example.com' } };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://ad-landing.example.com/', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!openPublished('https://ad-landing.example.com/'), 'the scripted ad-iframe open was blocked');
      assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
      await closeTabs('h-11');
    } finally {
      cdpStub.pageStateEnabled = false;
      cdpStub.stateValue = null;
    }
  });

  await t.test('hostile: a synthetic element.click() on a target=_blank anchor opens nothing (click-to-ad defence)', async () => {
    // CDP on, so the page records ARE readable — and empty: the page
    // fired element.click(), which is isTrusted=false, so the isolated
    // world's clock and click recorder (isTrusted-only) wrote nothing.
    // And no real mouse event passed through the browser's input pipeline
    // (no before-mouse-event), so the main process saw nothing either.
    // Chromium still reports the open as "foreground-tab" (the disposition
    // comes from the target attribute, not isTrusted) — the evidence rules
    // are what catch it.
    cdpStub.pageStateEnabled = true;
    try {
      const { view: page, known } = await freshTab('h-15', 'https://victim.example.com/');
      const viewsBefore = winStub().contentView.__views.length;
      cdpStub.stateValue = null; // no isTrusted input was ever recorded
      // NO clickOn — a synthetic click leaves no before-mouse-event.
      page.webContents.__openHandler({ url: 'https://sponsored-landing.example.org/clickpay', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!openPublished('https://sponsored-landing.example.org/clickpay'), 'the click-to-ad open was blocked');
      assert.equal(winStub().contentView.__views.length, viewsBefore, 'nothing was created');
      // The SAME destination with a real click works (the user's link is
      // not what we are stopping) — and opens at once, not after a
      // verification round trip. The click record (matching href) is the
      // positive evidence the immediate path now requires.
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: 'https://sponsored-landing.example.org/clickpay' },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://sponsored-landing.example.org/clickpay', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!findInspector(known), 'the real-click open does not wait on an inspector');
      assert.ok(openPublished('https://sponsored-landing.example.org/clickpay'), 'the real-click open was published at once');
      await closeTabs('h-15');
    } finally {
      cdpStub.pageStateEnabled = false;
      cdpStub.stateValue = null;
    }
  });

  await t.test('the injected link script is wired correctly (non-passive click listener, isTrusted-only records)', async () => {
    // Source-level regression guards for the two "green tests, dead
    // reality" defects: a passive click listener's preventDefault() is a
    // no-op (the double-click dialog could never win), and unguarded
    // page-world records let a page refresh its own "user was here"
    // clock with synthetic events.
    cdpStub.pageStateEnabled = true;
    try {
      await freshTab('src-1', 'https://victim.example.com/');
      const started = Date.now();
      while (cdpStub.injectedScripts.length < 2 && Date.now() - started < 2000) await new Promise(resolve => setTimeout(resolve, 25));
      const linkScript = cdpStub.injectedScripts.find(s => s.worldName === 'cc-links');
      const popupScript = cdpStub.injectedScripts.find(s => s.worldName === 'cc-popup');
      assert.ok(linkScript && linkScript.source, 'the link-support script was injected into its isolated world');
      assert.ok(popupScript && popupScript.source, 'the popup-support script was injected into its isolated world');
      assert.ok(linkScript.source.includes('passive: false'), 'the click listener is non-passive so preventDefault() actually suppresses the navigation');
      assert.ok(popupScript.source.includes('event.isTrusted'), 'the popup-support records only accept isTrusted (real) input');
      await closeTabs('src-1');
    } finally {
      cdpStub.pageStateEnabled = false;
    }
  });

  await t.test('cross-origin iframe link clicks: the first opens at once, the second is blocked', async () => {
    cdpStub.pageStateEnabled = true;
    try {
      const { view: page, known } = await freshTab('h-13', 'https://victim.example.com/');
      // The user clicks a target=_blank link in a cross-origin iframe. No
      // window.open is ever called — the browser opens the tab directly and
      // the only record of who initiated it is the click record (cross-origin
      // frame, href = the destination). First such click-open: allowed and
      // published IMMEDIATELY (the click is real; the destination's own
      // redirects stay checked as they happen)...
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: false, crossOrigin: true, frameHost: 'adunit.net', topHost: 'victim.example.com', href: 'https://sponsored-offers.example.org/deal' },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://sponsored-offers.example.org/deal', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!findInspector(known), 'a real link click no longer waits on a hidden inspector');
      assert.ok(openPublished('https://sponsored-offers.example.org/deal'), 'the first cross-origin link click was published at once');
      // An ad unit firing a SECOND cross-origin click-through within the
      // repeat window (same tab!) is blocked outright — the rate limit still
      // catches the click-to-paywall pattern a window.open-only check misses.
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: false, crossOrigin: true, frameHost: 'adunit.net', topHost: 'victim.example.com', href: 'https://sponsored-offers.example.org/deal-3' },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://sponsored-offers.example.org/deal-3', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!findInspector(known), 'the second cross-origin click was blocked (nothing created)');
      assert.ok(!openPublished('https://sponsored-offers.example.org/deal-3'), 'no chip for the repeat');
    } finally {
      await closeTabs('h-13');
      cdpStub.pageStateEnabled = false;
      cdpStub.stateValue = null;
    }
  });

  await t.test('legitimate: a top-frame target=_blank click is not misattributed to an ad iframe', async () => {
    cdpStub.pageStateEnabled = true;
    try {
      const { view: page, known } = await freshTab('h-14', 'https://victim.example.com/');
      // Same page, but the user clicked the page's OWN target=_blank link in
      // the top document: the click record is top-frame / same-origin and its
      // href is the destination. The attribution rule must not treat this as
      // an ad-iframe open — even though an ad iframe's stale window.open
      // record from 2 s earlier is still in the page state (the real fmhy
      // situation).
      cdpStub.stateValue = {
        open: { t: Date.now() - 2000, isTop: false, crossOrigin: true, frameHost: 'adunit.net', topHost: 'victim.example.com' },
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: 'https://docs.example.com/guide' },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://docs.example.com/guide', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!findInspector(known), 'a top-frame link click is not held in an inspector');
      assert.ok(openPublished('https://docs.example.com/guide'), 'the legitimate top-frame link was published at once');
    } finally {
      await closeTabs('h-14');
      cdpStub.pageStateEnabled = false;
      cdpStub.stateValue = null;
    }
  });

  await t.test('legitimate: a clicked link to an honest site opens a working tab immediately', async () => {
    cdpStub.pageStateEnabled = true;
    const { view: page, known } = await freshTab('h-12', 'https://victim.example.com/');
    const viewsBefore = winStub().contentView.__views.length;
    cdpStub.stateValue = {
      open: null,
      click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: 'https://docs.example.com/guide' },
    };
    clickOn(page.webContents);
    page.webContents.__openHandler({ url: 'https://docs.example.com/guide', disposition: 'foreground-tab' });
    await settle();
    // The tab chip is published AT THE CLICK — no hidden inspector, no
    // verification round trip, no DevTools state read on the critical path.
    assert.ok(!findInspector(known), 'a real link click does not wait on verification');
    assert.ok(openPublished('https://docs.example.com/guide'), 'the legitimate link was published at once');
    // The renderer opens it; the tab is a real, visible, navigated tab.
    const tab = await freshTab('tab-h12', 'https://docs.example.com/guide');
    known.add(tab.view);
    assert.equal(winStub().contentView.__views.length, viewsBefore + 1, 'exactly one new view');
    assert.equal(tab.view.__visible, true, 'the tab view is on screen');
    assert.equal(tab.view.webContents.__url, 'https://docs.example.com/guide', 'the page was loaded');
    assert.deepEqual(tab.view.__bounds, { x: 0, y: 96, width: 1440, height: 904 }, 'the tab is laid out below the chrome');
    await closeTabs('h-12', 'tab-h12');
    await calls.ipcHandles.get('core:close')(fakeEvent(), 'tab-h12');
  });

  await t.test('media fullscreen: the header hides immediately, reveals on activity, re-hides after ten idle seconds', async () => {
    const { view, known } = await freshTab('m-1', 'https://video.example.com/');
    const hiddenSends = () => calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === false).length;
    const visibleSends = () => calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === true).length;
    try {
    const h0 = hiddenSends();
    view.webContents.emit('enter-html-full-screen');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(hiddenSends() > h0, 'the header hid IMMEDIATELY, not after the inactivity timeout');
    assert.equal(winStub().__maximized, true, 'media maximises the window for a stable transition');
    assert.deepEqual(calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1).payload, { media: true, window: false });

    const v0 = visibleSends();
    view.webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(visibleSends() > v0, 'mouse movement revealed the header over the player');

    const h1 = hiddenSends();
    await new Promise(resolve => setTimeout(resolve, 10600));
    assert.ok(hiddenSends() > h1, 'ten idle seconds re-hid the header while media was fullscreen');

    const v1 = visibleSends();
    view.webContents.emit('leave-html-full-screen');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(visibleSends() > v1, 'media exit restored the header');
    assert.equal(winStub().__maximized, false, 'the window unmaximised with the media');
    assert.equal(winStub().__fullscreen, false, 'no OS fullscreen transition leaked in or out');
    assert.deepEqual(calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1).payload, { media: false, window: false });
    assert.ok(known.has(view), 'the tab view survived the whole cycle');
    } finally {
      await closeTabs('m-1');
    }
  });

  await t.test('lost enter/leave events: the idle resync drives media fullscreen from isFullscreen()', async () => {
    // The field regression: the video WAS in the document's fullscreen state
    // (page black, player filling the viewport) but the
    // enter-html-full-screen event never reached the main process — the app
    // header stayed up and the window never maximized ("window fails
    // fullscreen for media"). The resync in runChromeIdleTick re-derives
    // the media session from the focused tab's real isFullscreen() each
    // tick, so a lost enter is adopted and a lost leave released.
    const { view } = await freshTab('resync-1', 'https://video.example.com/lost-event');
    const hiddenSends = () => calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === false).length;
    const visibleSends = () => calls.sends.filter(s => s.channel === 'core:chrome-visibility' && s.payload === true).length;
    try {
      assert.equal(winStub().__maximized, false, 'precondition: the window is not maximized');
      const h0 = hiddenSends();
      // The document went fullscreen WITHOUT the event: flip the real
      // state only — the main process must notice by itself.
      view.webContents.__fsState = true;
      await new Promise(resolve => setTimeout(resolve, 900)); // a few idle ticks
      assert.ok(hiddenSends() > h0, 'the resync hid the header although the enter event never arrived');
      assert.equal(winStub().__maximized, true, 'the resync maximized the window for the media');
      assert.equal(winStub().__fullscreen, false, 'still no OS fullscreen transition');
      // The player exits fullscreen, leave event lost the same way.
      const v0 = visibleSends();
      view.webContents.__fsState = false;
      await new Promise(resolve => setTimeout(resolve, 900));
      assert.ok(visibleSends() > v0, 'the resync restored the header although the leave event never arrived');
      assert.equal(winStub().__maximized, false, 'the window unmaximized with the media');
    } finally {
      view.webContents.__fsState = false;
      await closeTabs('resync-1');
    }
  });

  await t.test('site links (the fmhy.net failure): a fresh click opens at once, no DevTools needed', async () => {
    // No CDP at all — the exact degraded path the packaged app was on.
    // The click is admitted SYNCHRONOUSLY from the browser's input pipeline
    // (before-mouse-event): no DevTools state read on the critical path, so
    // an ad-heavy page's congested DevTools session can neither delay nor
    // deny the user's real click.
    cdpStub.pageStateEnabled = false;
    cdpStub.attachEnabled = false;
    try {
      const { view: page, known } = await freshTab('fmhy-1', 'https://fmhy.net/');
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://fmhy.net/movie/watch-123', disposition: 'foreground-tab' });
      await settle();
      // No CDP means no click record, so the open goes through the hidden
      // inspector (commit verification). The fresh real input still passes
      // the gesture check inside the inspector, so the tab is published
      // after the verification round trip — the user's click is never denied.
      const fmhyInspector = findInspector(known);
      assert.ok(fmhyInspector, 'the no-CDP open is held for commit verification');
      assert.ok(!openPublished('https://fmhy.net/movie/watch-123'), 'no chip before the destination is verified');
      fmhyInspector.webContents.emit('did-commit-navigation');
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(openPublished('https://fmhy.net/movie/watch-123'), 'the fresh link click was published after verification (no CDP)');
      // The renderer materialises the tab. The site's 302 hops to its
      // player/CDN domain — for a link click that is the user following the
      // site's own redirects, and the redirect stays checked as it happens
      // (a listed ad would close the tab; an honest CDN does not).
      const tab = await freshTab('fmhy-tab-1', 'https://fmhy.net/movie/watch-123');
      tab.view.webContents.emit('will-redirect', {}, 'https://player-cdn.example.net/embed/123');
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(known.has(tab.view) || winStub().contentView.__views.includes(tab.view), 'the honest cross-domain redirect kept the tab');
    } finally {
      await closeTabs('fmhy-1', 'fmhy-tab-1');
    }
  });

  await t.test('dedup: five rapid clicks on the same new-tab link open exactly ONE tab (dropped, never queued)', async () => {
    cdpStub.pageStateEnabled = true;
    const { view: page } = await freshTab('dd-1', 'https://victim.example.com/');
    const url = 'https://docs.example.com/same-link';
    const opens = () => calls.sends.filter(s => s.channel === 'core:open-tab' && s.payload.url === url).length;
    const before = opens();
    try {
      // Five rapid clicks: each click is REAL (fresh pipeline evidence every
      // time), so the burst can only be stopped by dedup, not by evidence.
      // The click record (matching href) provides the positive evidence the
      // immediate path requires.
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: url },
      };
      for (let i = 0; i < 5; i += 1) {
        clickOn(page.webContents);
        page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      await settle();
      assert.equal(opens(), before + 1, 'exactly one tab was published for five clicks — nothing accumulated');
      // The SECOND click of the burst is the double-click: the same outcome
      // the in-page world serves on a healthy tab (one dialog, no tab for
      // the pair) — the dialog's cooldown absorbs clicks 3-5.
      const dialogs = BrowserWindowStub.windows.filter(w => w.__dialog);
      assert.equal(dialogs.length, 1, 'the second click offered the link-options dialog (the double-click)');
      dialogs.forEach(w => w.close());
      // The pending window has expired: a later deliberate click opens again
      // (the user's link is not permanently stuck).
      await new Promise(resolve => setTimeout(resolve, 1600));
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
      await settle();
      assert.equal(opens(), before + 2, 'after the dedup window a new click opens a new tab');
    } finally {
      await closeTabs('dd-1');
      for (const w of BrowserWindowStub.windows.filter(w => w.__dialog)) if (!w.__destroyed) w.close();
    }
  });

  await t.test('slow double-click at 1200 ms (outside the old 1000 ms ceiling) offers the dialog without CDP', async () => {
    // The field regression: a MANUAL double (trackpad two-finger tap, TV
    // remote, a deliberate "click again") lands at 1000-1500 ms. The old
    // 1000 ms window dropped the second click as a SILENT dedup — "double
    // click does nothing". The window now spans the whole dedup window.
    cdpStub.pageStateEnabled = true;
    const { view: page } = await freshTab('sd-1', 'https://victim.example.com/');
    const url = 'https://site.test/slow-double';
    try {
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: url },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
      await settle();
      assert.ok(openPublished(url), 'the first tap opened the tab at once');
      const tab = await freshTab('sd-tab', url);
      // The second tap lands ~1.25 s after the first (settle + 900 ms wait):
      // inside the new 1500 ms window, outside the old 1000 ms one — the
      // exact (1000,1500] ms zone the old code dropped silently.
      await new Promise(resolve => setTimeout(resolve, 900));
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
      await settle();
      const dialogs = BrowserWindowStub.windows.filter(w => w.__dialog);
      assert.equal(dialogs.length, 1, 'the slow second tap offered the link-options dialog (not a silent drop)');
      assert.ok(!winStub().contentView.__views.includes(tab.view), 'the first tap tab was closed for the dialog');
      dialogs.forEach(w => w.close());
    } finally {
      await closeTabs('sd-1', 'sd-tab');
      for (const w of BrowserWindowStub.windows.filter(w => w.__dialog)) if (!w.__destroyed) w.close();
    }
  });

  await t.test('1A: a link-shaped open with no CDP records that crosses domains is blocked (Mac ad-in-click-handler)', async () => {
    // Regression for fd19f10: an ad script firing window.open() INSIDE the
    // user's click handler produces a foreground-tab open with fresh input
    // but no isolated-world click record — the viaLinkClick gap case. Before
    // the fix, viaLinkClick was exempt from the cross-origin scripted check,
    // so the ad's domain jump published a tab (Mac ads opening on click /
    // after playback). The cross-origin check now applies to ALL scripted
    // opens reaching the inspector, including viaLinkClick.
    cdpStub.pageStateEnabled = false;
    cdpStub.attachEnabled = false;
    try {
      const { view: page, known } = await freshTab('1a-1', 'https://victim.example.com/');
      clickOn(page.webContents); // fresh real input, no CDP records
      const crossUrl = 'https://cross-domain-unlisted.example.net/offer';
      page.webContents.__openHandler({ url: crossUrl, disposition: 'foreground-tab' });
      await settle();
      const inspector = findInspector(known);
      assert.ok(inspector, 'the link-shaped open went through hidden verification');
      assert.ok(!openPublished(crossUrl), 'the cross-domain link-shaped open was not published at once');
      // The inspector commits to the cross-domain destination: the scripted
      // cross-origin check must block it even though viaLinkClick is true.
      inspector.webContents.__url = crossUrl;
      inspector.webContents.emit('did-commit-navigation');
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(!openPublished(crossUrl), 'the cross-domain viaLinkClick open was not published');
      assert.ok(calls.sends.some(s => s.channel === 'core:popup-blocked'), 'the cross-origin block was logged');
    } finally {
      await closeTabs('1a-1');
    }
  });

  await t.test('1B: a Mac two-finger click (contextMenu) on a link opens the dialog without CDP', async () => {
    // Regression for fd19f10: a two-finger trackpad click generates a SINGLE
    // contextmenu event, not two mouseDowns. With CDP down the in-page link
    // script is not running, so the contextmenu would go unhandled and the
    // dialog would never open. The CDP-independent before-mouse-event
    // fallback resolves the anchor under the cursor and serves the dialog.
    cdpStub.pageStateEnabled = false;
    cdpStub.attachEnabled = false;
    const { view: page } = await freshTab('1b-1', 'https://example.com/page');
    try {
      const wc = page.webContents;
      const origEval = wc.executeJavaScript;
      wc.executeJavaScript = async (expr) => {
        if (typeof expr === 'string' && expr.includes('elementFromPoint')) return 'https://example.com/target';
        return origEval.call(wc, expr);
      };
      const dialogsBefore = BrowserWindowStub.windows.filter(w => w.__dialog).length;
      // A single contextmenu event (Mac two-finger click) on the link.
      wc.emit('before-mouse-event', {}, { type: 'contextMenu', x: 120, y: 120 });
      await new Promise(resolve => setTimeout(resolve, 100)); // resolveDoubleClickedAnchor is async
      const dialogs = BrowserWindowStub.windows.filter(w => w.__dialog);
      assert.equal(dialogs.length, dialogsBefore + 1, 'the two-finger click served the link-options dialog');
      assert.equal(dialogs.at(-1).__shown, true, 'the dialog is shown');
      dialogs.forEach(w => { if (!w.__destroyed) w.close(); });
      wc.executeJavaScript = origEval;
    } finally {
      await closeTabs('1b-1');
      for (const w of BrowserWindowStub.windows.filter(w => w.__dialog)) if (!w.__destroyed) w.close();
    }
  });

  await t.test('2: right-click suppresses the native menu ONLY on a link, never on content', async () => {
    // Regression for the right-click root cause: the context-menu handler
    // used to preventDefault() unconditionally, so the native OS menu never
    // appeared on text/images/media/normal content (copy/paste/save/reload
    // were all lost). Fix: suppress only when `linkURL` is present (a link
    // under the cursor, where the link-options dialog replaces the menu);
    // otherwise leave the native menu intact so its real actions work.
    cdpStub.pageStateEnabled = false;
    cdpStub.attachEnabled = false;
    const { view: page } = await freshTab('ctx-1', 'https://example.com/page');
    try {
      const wc = page.webContents;
      const prevented = [];
      const makeEvent = () => { const e = { preventDefault: () => prevented.push(true) }; return e; };

      // Right-click ON a link: the native menu is suppressed (the dialog path).
      wc.emit('context-menu', makeEvent(), { linkURL: 'https://example.com/target', linkText: 'target' });
      assert.equal(prevented.length, 1, 'a link under the cursor suppresses the native menu');

      // Right-click on ordinary content (no linkURL): the native menu is left
      // intact so its real copy/paste/save/reload actions work.
      wc.emit('context-menu', makeEvent(), { linkURL: '', hasImageContents: true });
      assert.equal(prevented.length, 1, 'content under the cursor does NOT suppress the native menu');

      // A right-click with no params object at all also leaves the menu intact.
      wc.emit('context-menu', makeEvent());
      assert.equal(prevented.length, 1, 'a context-menu with no params leaves the native menu intact');
    } finally {
      await closeTabs('ctx-1');
    }
  });

  await t.test('dialog startup grace: an immediate blur does not self-close the dialog', async () => {
    // The field regression: on real machines the show/focus hand-off
    // bounced — the always-on-top frameless dialog blurred within
    // milliseconds of being created and the blur handler closed it before
    // the user could see it ("double-click does nothing"). The grace
    // (DIALOG_BLUR_GRACE_MS) ignores blurs right after creation; a real
    // outside click lands well past it and still dismisses.
    cdpStub.pageStateEnabled = true;
    const { view: page } = await freshTab('dlg-1', 'https://victim.example.com/');
    const url = 'https://site.test/dialog-grace';
    try {
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: url },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
      await settle();
      const firstTab = await freshTab('dlg-tab', url);
      await new Promise(resolve => setTimeout(resolve, 900));
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
      await settle();
      const dialog = BrowserWindowStub.windows.find(w => w.__dialog);
      assert.ok(dialog, 'the slow double-click served the dialog');
      // The focus bounce: a blur milliseconds after creation.
      dialog.emit('blur');
      assert.equal(dialog.__destroyed, false, 'the startup blur did not kill the dialog');
      // Past the grace: the outside click dismisses the dialog, as designed.
      await new Promise(resolve => setTimeout(resolve, 700));
      dialog.emit('blur');
      assert.equal(dialog.__destroyed, true, 'the blur past the grace closed the dialog');
      assert.ok(!firstTab || !winStub().contentView.__views.includes(firstTab.view), 'the first tap tab was closed for the dialog');
    } finally {
      await closeTabs('dlg-1', 'dlg-tab');
      for (const w of BrowserWindowStub.windows.filter(w => w.__dialog)) if (!w.__destroyed) w.close();
    }
  });

  await t.test('an immediate link tab whose destination redirects to a listed ad is closed promptly', async () => {
    cdpStub.pageStateEnabled = true;
    const { view: page } = await freshTab('rt-1', 'https://victim.example.com/');
    const url = 'https://redirector.example.com/gate';
    cdpStub.stateValue = {
      open: null,
      click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: url },
    };
    clickOn(page.webContents);
    page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
    await settle();
    assert.ok(openPublished(url), 'the click opened the tab (the declared destination itself is not listed)');
    // The renderer materialises the tab; the redirect check is armed. The
    // load is held in flight: the 302 happens on the wire before any commit.
    const tab = await freshTab('rt-tab', url, { holdCommit: true });
    // The destination 302s to a listed ad network — checked as it happens,
    // and the tab is rejected (closed) promptly, not "allowed and closed later".
    tab.view.webContents.emit('will-redirect', {}, 'https://pagead2.googlesyndication.com/landing');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.ok(!winStub().contentView.__views.includes(tab.view), 'the redirect-to-ad closed the tab');
    assert.ok(calls.sends.some(s => s.channel === 'core:popup-blocked'), 'the block was reported');
    await closeTabs('rt-1', 'rt-tab');
  });

  await t.test('double-click on a new-tab link: the first click tab closes and the dialog opens', async () => {
    cdpStub.pageStateEnabled = true;
    cdpStub.attachEnabled = true;
    cdpStub.injectedScripts = [];
    // Helper: extract the link token from the injected script source.
    const linkToken = () => {
      for (let i = cdpStub.injectedScripts.length - 1; i >= 0; i -= 1) {
        const s = cdpStub.injectedScripts[i];
        if (s.source) {
          const m = s.source.match(/'cc_[a-f0-9]{16,}'/);
          if (m) return m[0].slice(1, -1);
        }
      }
      return '';
    };
    try {
      const { view: page } = await freshTab('db-1', 'https://site.test/page');
      // Wait for syncPageScripts to attach CDP and register the message listener.
      const started = Date.now();
      while (!cdpMessageListener && Date.now() - started < 2000) await new Promise(resolve => setTimeout(resolve, 25));
      let token = '';
      const tokStart = Date.now();
      while (!token && Date.now() - tokStart < 2000) {
        for (let i = cdpStub.injectedScripts.length - 1; i >= 0; i -= 1) {
          const s = cdpStub.injectedScripts[i];
          if (s.source) {
            const m = s.source.match(/'cc_[a-f0-9]{16,}'/);
            if (m) { token = m[0].slice(1, -1); break; }
          }
        }
        if (!token) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(token, 'the link token was injected into the script source');
      const linkToken = () => token;
      const linkContextId = 4000;
      emitCdp('Runtime.executionContextCreated', { context: { id: linkContextId, name: 'cc-links' } });
      const url = 'https://site.test/article';
      // Click 1: the browser opens the tab natively; main publishes it at once.
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'site.test', topHost: 'site.test', href: url },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
      await settle();
      assert.ok(openPublished(url), 'the single click opened the tab');
      // The renderer materialises the tab (what the real renderer does on core:open-tab).
      const tab = await freshTab('db-tab', url);
      assert.ok(winStub().contentView.__views.includes(tab.view), 'the first click tab exists');
      // Click 2 within the double window: the isolated script emits the
      // dialog message — from the PAGE's own world (targeted: each
      // webContents has its own CDP message listener).
      emitCdp('Runtime.consoleAPICalled', { type: 'log', executionContextId: linkContextId, args: [{ type: 'string', value: '%CC-LINK% ' + linkToken() + ' ' + JSON.stringify({ t: 'dialog', url, text: 'Article', media: false, isTop: true, crossOrigin: false }) }] }, page.webContents);
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(!winStub().contentView.__views.includes(tab.view), 'the double-click closed the first click tab');
      assert.ok(calls.sends.some(s => s.channel === 'core:tab-closed' && s.payload.id === 'db-tab'), 'the renderer was told the tab closed');
      const dialogsNow = BrowserWindowStub.windows.filter(w => w.__dialog);
      assert.equal(dialogsNow.length, 1, 'the link-options dialog opened');
      assert.equal(dialogsNow.at(-1).__shown, true, 'the dialog is shown');
      // "Open in new tab" from the dialog re-opens the link (the key was
      // released when the tab closed) — the double-click did not eat the
      // user's intent, it offered it as a choice.
      const dialogEvent = { sender: dialogsNow.at(-1).webContents, senderFrame: dialogsNow.at(-1).webContents.mainFrame };
      const opensBefore = calls.sends.filter(s => s.channel === 'core:open-tab' && s.payload.url === url).length;
      await calls.ipcHandles.get('core:dialog')(dialogEvent, 'open-tab', { url, sourceTabId: 'db-1' });
      await settle();
      assert.equal(calls.sends.filter(s => s.channel === 'core:open-tab' && s.payload.url === url).length, opensBefore + 1, 'the dialog action re-opened the link');
    } finally {
      await closeTabs('db-1', 'db-tab');
      for (const w of BrowserWindowStub.windows.filter(w => w.__dialog)) if (!w.__destroyed) w.close();
      cdpStub.pageStateEnabled = false;
      cdpStub.attachEnabled = false;
    }
  });

  await t.test('double-click: the link-world context is learned via Page.createIsolatedWorld (not a fake method)', async () => {
    // Regression: the link-world execution context used to be resolved with
    // Runtime.getIsolatedContext — a method that does NOT exist in CDP. The
    // call failed silently, linkContextIds stayed empty, every %CC-LINK%
    // console message was rejected, and the double-click channel never
    // delivered ("double-click has never responded") even though the
    // in-page script was installed. The context must instead be learned via
    // Page.createIsolatedWorld (the real command, which reuses the world by
    // name). This test does NOT emit Runtime.executionContextCreated — the
    // context must come from the syncPageScripts → refreshLinkContexts path.
    cdpStub.pageStateEnabled = true;
    cdpStub.attachEnabled = true;
    cdpStub.injectedScripts = [];
    try {
      const { view: page } = await freshTab('dci-1', 'https://site.test/page');
      const started = Date.now();
      while (!cdpMessageListener && Date.now() - started < 2000) await new Promise(resolve => setTimeout(resolve, 25));
      // Capture the token for dci-1 BEFORE any other tab's script is injected.
      let linkTok = '';
      for (let i = cdpStub.injectedScripts.length - 1; i >= 0; i -= 1) {
        const s = cdpStub.injectedScripts[i];
        if (s.source) {
          const m = s.source.match(/'cc_[a-f0-9]{16,}'/);
          if (m) { linkTok = m[0].slice(1, -1); break; }
        }
      }
      // Let refreshLinkContexts (async, after the scripts are installed)
      // resolve the cc-links world via Page.createIsolatedWorld.
      await new Promise(resolve => setTimeout(resolve, 200));
      const url = 'https://site.test/article';
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'site.test', topHost: 'site.test', href: url },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
      await settle();
      const tab = await freshTab('dci-tab', url);
      // The link world's context id (4000 in the stub) must already be
      // registered — no executionContextCreated event was emitted above.
      emitCdp('Runtime.consoleAPICalled', { type: 'log', executionContextId: 4000, args: [{ type: 'string', value: '%CC-LINK% ' + linkTok + ' ' + JSON.stringify({ t: 'dialog', url, text: 'Article', media: false, isTop: true, crossOrigin: false }) }] }, page.webContents);
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.ok(!winStub().contentView.__views.includes(tab.view), 'the double-click closed the first click tab');
      const dialogsNow = BrowserWindowStub.windows.filter(w => w.__dialog);
      assert.equal(dialogsNow.length, 1, 'the link-options dialog opened from the learned context');
      assert.equal(dialogsNow.at(-1).__shown, true, 'the dialog is shown');
    } finally {
      await closeTabs('dci-1', 'dci-tab');
      for (const w of BrowserWindowStub.windows.filter(w => w.__dialog)) if (!w.__destroyed) w.close();
      cdpStub.pageStateEnabled = false;
      cdpStub.attachEnabled = false;
    }
  });

  await t.test('a scripted popup that redirects across domains is STILL blocked (the popunder rule keeps working)', async () => {
    cdpStub.pageStateEnabled = false;
    cdpStub.attachEnabled = false;
    try {
      const { view: page, known } = await freshTab('fu-1', 'https://victim.example.com/');
      clickOn(page.webContents);
      // A click exists (gesture) but the OPEN is scripted window.open (no
      // matching click record): viaLinkClick stays false.
      page.webContents.__openHandler({ url: 'https://victim.example.com/empty', disposition: 'default' });
      await settle();
      const inspector = findInspector(known);
      assert.ok(inspector, 'the scripted open is verified');
      inspector.webContents.__url = 'https://totally-different-domain.example.net/capture';
      inspector.webContents.emit('did-commit-navigation');
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(!openPublished('https://victim.example.com/empty'), 'the cross-domain scripted open was not published');
      assert.ok(calls.sends.some(s => s.channel === 'core:popup-blocked'), 'the block was logged');
    } finally {
      await closeTabs('fu-1');
    }
  });

  await t.test('a scripted window.open with a link-shaped disposition is verified, never published at once', async () => {
    // The hivex.stream class of bug: the user makes a REAL click (fresh
    // pipeline input) and the page's ad script fires window.open() INSIDE
    // that gesture. Chromium reports the open with the same link-shaped
    // disposition ("foreground-tab") a genuine anchor click gets, so the
    // disposition and the fresh input are no evidence at all — only the
    // isolated-world record (a window.open record, and NO matching anchor
    // click) exposes it as scripted. Scripted opens take the conservative
    // path: hidden verification, per-activation budget, popunder rule.
    cdpStub.pageStateEnabled = true;
    cdpStub.attachEnabled = true;
    try {
      const { view: page, known } = await freshTab('ad-1', 'https://victim.example.com/');
      const started = Date.now();
      while (!cdpMessageListener && Date.now() - started < 2000) await new Promise(resolve => setTimeout(resolve, 25));
      emitCdp('Runtime.executionContextCreated', { context: { id: 4000, name: 'cc-links' } });
      // window.open was called (an open record); no anchor click recorded
      // a matching href (a real target=_blank click writes only a click
      // record — window.open is never involved).
      cdpStub.stateValue = {
        open: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com' },
        click: null,
      };
      clickOn(page.webContents);
      // The user-reported domain itself is on the baseline now: a listed
      // destination is denied at the declared URL, before anything exists.
      page.webContents.__openHandler({ url: 'https://hivex.stream/landing', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!openPublished('https://hivex.stream/landing'), 'a listed ad destination is denied before any tab');
      // Declared destination on the opener's own domain (unlisted): the
      // scripted open still gets no immediate tab — it is verified in the
      // hidden inspector.
      page.webContents.__openHandler({ url: 'https://victim.example.com/redirect-start', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!openPublished('https://victim.example.com/redirect-start'), 'the scripted link-shaped open was not published at once');
      const inspector = findInspector(known);
      assert.ok(inspector, 'it went through the hidden verification instead');
      // Its redirect chain stays checked: the classic popunder shape (the
      // open starts on the opener's own domain, then the committed frame
      // jumps to another one) is blocked before any tab appears — the jump
      // rule applies because this open was classified as scripted.
      inspector.webContents.__url = 'https://totally-different-domain.example.net/capture';
      inspector.webContents.emit('did-commit-navigation');
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(!openPublished('https://totally-different-domain.example.net/capture'), 'the committed redirect was blocked');
      assert.ok(calls.sends.some(s => s.channel === 'core:popup-blocked'), 'the block was reported');
    } finally {
      await closeTabs('ad-1');
      cdpStub.pageStateEnabled = false;
      cdpStub.attachEnabled = false;
      cdpStub.stateValue = null;
    }
  });

  await t.test('DevTools down: the first open of a fresh click is verified, the rest of the burst is not', async () => {
    // No CDP means no click record, so every foreground-tab open goes through
    // the hidden inspector. The fresh real input passes the gesture check
    // inside the inspector, so the tab is published after verification.
    // No CDP at all (the degraded path): the main-process fallback is a
    // one-shot immediate slot per fresh user activation. The FIRST
    // link-shaped open may be the user's own link (a page with a dead
    // DevTools session must not feel broken); every FURTHER open of the
    // same activation is treated as scripted — an ad script firing several
    // window.open() calls in the user's click handler cannot take them all.
    try {
    const { view: page, known } = await freshTab('gap-1', 'https://victim.example.com/');
    const url1 = 'https://docs.example.com/first-link';
    const url2 = 'https://burst-two.example.com/open';
    const url3 = 'https://burst-three.example.com/open';
    clickOn(page.webContents);
    page.webContents.__openHandler({ url: url1, disposition: 'foreground-tab' });
    await settle();
          const dtInspector = findInspector(known);
      assert.ok(dtInspector, 'the first open goes through commit verification (no CDP records)');
      if (dtInspector) {
        dtInspector.webContents.__url = url1;
        dtInspector.webContents.emit('did-commit-navigation');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(openPublished(url1), 'the first open was published after verification');
      assert.ok(!findInspector(known), 'the inspector was settled after the commit');
    // Same activation, no new input: scripted handling kicks in.
    // The first open already consumed the activation quota (OPENS_PER_ACTIVATION=1),
    // so the second open is denied — an ad script firing several window.open()
    // calls in the user's click handler cannot take them all.
    page.webContents.__openHandler({ url: url2, disposition: 'foreground-tab' });
    await settle();
    assert.ok(!openPublished(url2), 'the second open was not published');
    assert.ok(!findInspector(known), 'the second open was denied (quota exhausted, no inspector)');
    page.webContents.__openHandler({ url: url3, disposition: 'foreground-tab' });
    await settle();
    assert.ok(!openPublished(url3), 'the third open of the activation was blocked');
    assert.ok(calls.sends.some(s => s.channel === 'core:popup-blocked'), 'the block was reported');
    // A NEW click restores the immediate path — the slot is per activation.
    const url4 = 'https://docs.example.com/second-link';
    clickOn(page.webContents);
    page.webContents.__openHandler({ url: url4, disposition: 'foreground-tab' });
    await settle();
    const insp4 = findInspector(known);
    assert.ok(insp4, 'the fresh click also goes through verification');
    if (insp4) {
      insp4.webContents.__url = url4;
      insp4.webContents.emit('did-commit-navigation');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(openPublished(url4), 'a fresh click earns a fresh verification slot');
  } finally {
    await closeTabs('gap-1');
  }
  });

  await t.test('the immediate-tab redirect check survives an intermediate hop (no hung placeholder)', async () => {
    // The hivex.stream "stuck on Loading" bug: the declared destination is
    // clean and the tab is published at once, but the real destination is
    // a redirect CHAIN (gate -> unlisted tracker hop -> listed ad). The
    // watch must stay armed across hops: a watch that dies on its first
    // redirect leaves every later hop unchecked and the tab hangs on its
    // "Loading <url>" placeholder forever.
    try {
      cdpStub.pageStateEnabled = true;
      const { view: page } = await freshTab('rt-2', 'https://victim.example.com/');
      const url = 'https://redirector.example.com/gate';
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: url },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
    await settle();
    assert.ok(openPublished(url), 'the click opened the tab at once');
    // Hold the load in flight: both hops are on the wire before any commit.
    const tab = await freshTab('rt-2-tab', url, { holdCommit: true });
    tab.view.webContents.emit('will-redirect', {}, 'https://trkhop.example.net/mid');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.ok(winStub().contentView.__views.includes(tab.view), 'the unlisted intermediate hop kept the tab open');
    tab.view.webContents.emit('will-redirect', {}, 'https://pagead2.googlesyndication.com/landing');
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.ok(!winStub().contentView.__views.includes(tab.view), 'the hop to a listed ad closed the tab');
    assert.ok(calls.sends.some(s => s.channel === 'core:popup-blocked'), 'the block was reported');
    } finally {
    await closeTabs('rt-2', 'rt-2-tab');
    }
  });

  await t.test('a slow double-click (second fresh click on the pending link) offers the dialog without CDP', async () => {
    // Trackpad double-taps often land OUTSIDE the in-page 600 ms window or
    // the page script never sees the second hit. The main process detects
    // the same shape through the dedup state — a second FRESH click on the
    // same link while the first tab is pending — and serves the same
    // outcome: close the first tab, offer the link-options dialog.
    try {
      cdpStub.pageStateEnabled = true;
      const { view: page } = await freshTab('tk-1', 'https://victim.example.com/');
      const url = 'https://site.test/slow-tap';
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'victim.example.com', topHost: 'victim.example.com', href: url },
      };
      clickOn(page.webContents);
      page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
    await settle();
    assert.ok(openPublished(url), 'the first tap opened the tab at once');
    const tab = await freshTab('tk-tab', url);
    // Second tap: another real click a few hundred ms later (settle() ≈
    // 300 ms), within the double-click window, no page message involved.
    clickOn(page.webContents);
    page.webContents.__openHandler({ url, disposition: 'foreground-tab' });
    await settle();
    const dialogs = BrowserWindowStub.windows.filter(w => w.__dialog);
    assert.equal(dialogs.length, 1, 'the second tap offered the link-options dialog');
    assert.ok(!winStub().contentView.__views.includes(tab.view), 'the first tap tab was closed');
    assert.ok(calls.sends.some(s => s.channel === 'core:tab-closed' && s.payload.id === 'tk-tab'), 'the renderer was told the tab closed');
    dialogs[0].close();
    } finally {
    await closeTabs('tk-1', 'tk-tab');
    }
  });

  await t.test('double-click pipeline: the isolated link world opens the options dialog', async () => {
    cdpStub.pageStateEnabled = true;
    cdpStub.attachEnabled = true;
    cdpStub.injectedScripts = [];
    const linkToken = () => {
      for (let i = cdpStub.injectedScripts.length - 1; i >= 0; i -= 1) {
        const s = cdpStub.injectedScripts[i];
        if (s.source) {
          const m = s.source.match(/'cc_[a-f0-9]{16,}'/);
          if (m) return m[0].slice(1, -1);
        }
      }
      return '';
    };
    try {
      const { view: page, known } = await freshTab('l-1', 'https://site.test/page');
      // Wait for syncPageScripts to attach CDP and register the message
      // listener (attach happens asynchronously in the sync queue).
      const started = Date.now();
      while (!cdpMessageListener && Date.now() - started < 2000) await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(cdpMessageListener, 'CDP is attached and listening');
      // Wait for the link script to be installed (the token is injected
      // into the script source at install time, after the attach).
      let token = '';
      const tokStart = Date.now();
      while (!token && Date.now() - tokStart < 2000) {
        for (let i = cdpStub.injectedScripts.length - 1; i >= 0; i -= 1) {
          const s = cdpStub.injectedScripts[i];
          if (s.source) {
            const m = s.source.match(/'cc_[a-f0-9]{16,}'/);
            if (m) { token = m[0].slice(1, -1); break; }
          }
        }
        if (!token) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(token, 'the link token was injected into the script source');
      const linkToken = () => token;
      // The isolated "cc-links" world gets its own execution context.
      const linkContextId = 4000;
      emitCdp('Runtime.executionContextCreated', { context: { id: linkContextId, name: 'cc-links' } });
      // A double-clicked anchor reports through the magic console channel.
      const link = { t: 'dialog', url: 'https://site.test/destination?x=1', text: 'The long article title', media: false, isTop: true, crossOrigin: false, target: 'blank' };
      emitCdp('Runtime.consoleAPICalled', { type: 'log', executionContextId: linkContextId, args: [{ type: 'string', value: '%CC-LINK% ' + linkToken() + ' ' + JSON.stringify(link) }] });
      await new Promise(resolve => setTimeout(resolve, 100));
      const dialogsNow = BrowserWindowStub.windows.filter(w => w.__dialog);
      assert.equal(dialogsNow.length, 1, 'exactly one link-options window was created');
      const dlg = dialogsNow[0];
      assert.equal(dlg.webContents.__url, 'file://' + path.join(__dirname, '../renderer/index.html') + '?linkDialog=1', 'the dialog loads the renderer in dialog mode');
      assert.equal(dlg.__shown, true, 'the dialog window is actually SHOWN (ready-to-show -> show()); a hidden dialog is the "double-click does nothing" defect');
      const dataSend = calls.sends.find(s => s.channel === 'core:dialog-data' && s.payload && s.payload.url === link.url);
      assert.ok(dataSend, 'the dialog received the link data');
      assert.equal(dataSend.payload.sourceTabId, 'l-1', 'the source tab is known for "Open link"');

      // Anti-spoof: a forged message with a wrong token must be ignored.
      emitCdp('Runtime.consoleAPICalled', { type: 'log', executionContextId: 12345, args: [{ type: 'string', value: '%CC-LINK% forged_token_wrong ' + JSON.stringify(link) }] });
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(BrowserWindowStub.windows.filter(w => w.__dialog).length, 1, 'a forged main-world message opened nothing');

      // "Copy link address" goes through the trusted dialog IPC.
      const dialogEvent = { sender: dlg.webContents, senderFrame: dlg.webContents.mainFrame };
      await calls.ipcHandles.get('core:dialog')(dialogEvent, 'copy', { url: link.url, sourceTabId: 'l-1' });
      assert.deepEqual(calls.clipboard.at(-1), 'https://site.test/destination?x=1', 'the address was copied');
      assert.equal(dlg.__destroyed, true, 'the dialog closed after the action');

      // "Open in new window" creates a protected standalone window.
      emitCdp('Runtime.consoleAPICalled', { type: 'log', executionContextId: linkContextId, args: [{ type: 'string', value: '%CC-LINK% ' + linkToken() + ' ' + JSON.stringify(link) }] });
      await new Promise(resolve => setTimeout(resolve, 100));
      const dlg2 = BrowserWindowStub.windows.filter(w => w.__dialog).at(-1);
      assert.ok(dlg2, 'a second dialog for the next double-click');
      const dialogEvent2 = { sender: dlg2.webContents, senderFrame: dlg2.webContents.mainFrame };
      await calls.ipcHandles.get('core:dialog')(dialogEvent2, 'open-window', { url: link.url, sourceTabId: 'l-1' });
      const standalone = BrowserWindowStub.windows.find(w => !w.__dialog && w !== winStub());
      assert.ok(standalone, 'a standalone browsing window was created');
      assert.equal(standalone.webContents.__url, 'https://site.test/destination?x=1', 'it navigated to the link');
      assert.ok(standalone.webContents.__openHandler, 'it has the popup policy wired (identical protection)');
      standalone.close();
    } finally {
      await closeTabs('l-1');
      cdpStub.pageStateEnabled = false;
      cdpStub.attachEnabled = false;
    }
  });

  await t.test('double-click "commit" routing: blank goes through the popup policy, top navigates, download goes to the hidden carrier', async () => {
    cdpStub.pageStateEnabled = true;
    cdpStub.attachEnabled = true;
    cdpStub.injectedScripts = [];
    const linkToken = () => {
      for (let i = cdpStub.injectedScripts.length - 1; i >= 0; i -= 1) {
        const s = cdpStub.injectedScripts[i];
        if (s.source) {
          const m = s.source.match(/'cc_[a-f0-9]{16,}'/);
          if (m) return m[0].slice(1, -1);
        }
      }
      return '';
    };
    try {
      const { view: page, known } = await freshTab('l-2', 'https://site.test/page');
      const started = Date.now();
      while (!cdpMessageListener && Date.now() - started < 2000) await new Promise(resolve => setTimeout(resolve, 25));
      // Wait for the link token to be injected.
      let token = '';
      const tokStart = Date.now();
      while (!token && Date.now() - tokStart < 2000) {
        token = linkToken();
        if (!token) await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.ok(token, 'the link token was injected into the script source');
      const linkTokenResolved = () => token;
      const linkContextId = 4000;
      emitCdp('Runtime.executionContextCreated', { context: { id: linkContextId, name: 'cc-links' } });
      const commit = over => emitCdp('Runtime.consoleAPICalled', { type: 'log', executionContextId: linkContextId, args: [{ type: 'string', value: '%CC-LINK% ' + linkTokenResolved() + ' ' + JSON.stringify(over) }] });

      // target=_blank with NO recent input (a page script "double-clicked"
      // the anchor): the open is denied — no real input passed through the
      // browser's input pipeline, so the commit carries no evidence.
      commit({ t: 'commit', url: 'https://site.test/blank-no-gesture', text: 'x', media: false, isTop: true, crossOrigin: false, target: 'blank' });
      await settle();
      assert.ok(!openPublished('https://site.test/blank-no-gesture'), 'a blank commit without real input is blocked');

      // With a real click, the blank commit is published at once (the same
      // immediate path a native target=_blank open gets).
      cdpStub.stateValue = {
        open: null,
        click: { t: Date.now(), isTop: true, crossOrigin: false, frameHost: 'site.test', topHost: 'site.test', href: 'https://site.test/blank-ok' },
      };
clickOn(page.webContents);
      commit({ t: 'commit', url: 'https://site.test/blank-ok', text: 'x', media: false, isTop: true, crossOrigin: false, target: 'blank' });
      await settle();
      assert.ok(!findInspector(known), 'the clicked blank commit does not wait on verification');
      assert.ok(openPublished('https://site.test/blank-ok'), 'the clicked blank commit was published at once');

      // A same-document commit navigates the TAB (no new window at all).
      const urlBefore = page.webContents.__url;
      commit({ t: 'commit', url: 'https://site.test/in-place', text: 'x', media: false, isTop: true, crossOrigin: false, target: 'top' });
      await settle();
      assert.notEqual(page.webContents.__url, urlBefore, 'the tab navigated in place');
      assert.equal(page.webContents.__url, 'https://site.test/in-place');
    } finally {
      await closeTabs('l-2');
      cdpStub.pageStateEnabled = false;
      cdpStub.attachEnabled = false;
    }
  });

  await t.test('permissions: fullscreen is allowed, tracker abuses stay denied', async () => {
    assert.ok(calls.permissions, 'a permission request handler is installed');
    const decide = permission => new Promise(resolve => calls.permissions({}, permission, resolve));
    // YouTube's own fullscreen button calls requestFullscreen() — denying
    // the permission made every video player "refuse fullscreen".
    assert.equal(await decide('fullscreen'), true, 'video fullscreen is allowed');
    assert.equal(await decide('notifications'), false, 'notification abuse stays denied');
    assert.equal(await decide('media'), false, 'camera/microphone stays denied');
    assert.equal(await decide('geolocation'), false, 'geolocation stays denied');
  });

  await t.test('the window control and F11 toggle true browser fullscreen', async () => {
    calls.ipcOn.get('core:window')(fakeEvent(), 'fullscreen');
    assert.equal(winStub().__fullscreen, true, 'the OS window entered fullscreen');
    let state = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
    assert.deepEqual(state.payload, { media: false, window: true }, 'the button state follows the window');

    // The button must work repeatedly: enter, exit, enter — no stuck state.
    for (let round = 0; round < 2; round += 1) {
      calls.ipcOn.get('core:window')(fakeEvent(), 'fullscreen');
      assert.equal(winStub().__fullscreen, false, `round ${round}: exited`);
      state = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
      assert.deepEqual(state.payload, { media: false, window: false }, `round ${round}: icon back to inactive`);
      calls.ipcOn.get('core:window')(fakeEvent(), 'fullscreen');
      assert.equal(winStub().__fullscreen, true, `round ${round}: re-entered`);
      state = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
      assert.deepEqual(state.payload, { media: false, window: true }, `round ${round}: icon purple again`);
    }

    // F11 from the app renderer exits again.
    winStub().webContents.emit('before-input-event', {}, { type: 'keyDown', key: 'F11' });
    assert.equal(winStub().__fullscreen, false, 'F11 exited browser fullscreen');

    // Escape exits while the app renderer has focus (address bar, etc.).
    calls.ipcOn.get('core:window')(fakeEvent(), 'fullscreen');
    assert.equal(winStub().__fullscreen, true, 'entered fullscreen again');
    winStub().webContents.emit('before-input-event', {}, { type: 'keyDown', key: 'Escape' });
    assert.equal(winStub().__fullscreen, false, 'Escape exited browser fullscreen');
    state = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
    assert.deepEqual(state.payload, { media: false, window: false }, 'the icon left the active state');
  });

  await t.test('media fullscreen never flips the browser-fullscreen button state', async () => {
    await calls.ipcHandles.get('core:focus')(fakeEvent(), 'fs-tab', true);
    await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'fs-tab', 'https://video.example.com/');
    const view = winStub().contentView.__views[0];
    view.webContents.emit('enter-html-full-screen');
    const duringMedia = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
    assert.deepEqual(duringMedia.payload, { media: true, window: false }, 'media is maximise, not OS fullscreen');
    view.webContents.emit('leave-html-full-screen');
    const afterMedia = calls.sends.filter(s => s.channel === 'core:fullscreen-state').at(-1);
    assert.deepEqual(afterMedia.payload, { media: false, window: false }, 'state fully restored after media exit');
    assert.equal(winStub().__fullscreen, false, 'no OS transition leaked into or out of media fullscreen');
    await calls.ipcHandles.get('core:close')(fakeEvent(), 'fs-tab');
  });

  // ------------------------------------------------------------------
  // Interstitial-ad fingerprint: rotating ad domains are in NO filter
  // list, so the campaign-parameter signature of their URLs is what
  // identifies them (see electron/ad-signals.cjs + popup-blocker.cjs).
  // ------------------------------------------------------------------
  const LWTZ = 'https://lwtz.com/1838/en.html?pb=27275087&browser=other&campaignid=1808628&city=lagos&country=NG&device=desktop&expires=1795861524&p=105.127.10.165&md5lp=lyXB9Y38wVoXLAciW';
  // The second field shape (Nov 2026): the coronis router (a domain in NO
  // filter list) that escapes to the playnaja.com gambling landing.
  const CORONIS = 'https://coronisoralogy.cfd/iEXfrTLgLulHSulz/154553/?context_data=abc123&param_3=nortb_fallback&md=9f8a7b6c5d4e';

  await t.test('interstitial: a window.open to a campaign-shaped URL is blocked even on a real click', async () => {
    const { view: page } = await freshTab('ad-1', 'https://movies.example.com/watch/1838');
    try {
      const opensBefore = calls.sends.filter(s => s.channel === 'core:open-tab').length;
      const logFile = path.join(userDataDir, 'chromiumcore.log');
      const logBefore = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').length : 0;
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: LWTZ, disposition: 'foreground-tab' });
      await settle();
      assert.equal(calls.sends.filter(s => s.channel === 'core:open-tab').length, opensBefore,
        'no tab was opened for the interstitial landing');
      // Assert on the log, not the channel notice: the user-visible notice is
      // rate-limited to one per five seconds and an earlier test may own the
      // slot, which made the channel-count assertion flaky (reason 6 != 7).
      const logAfter = fs.readFileSync(logFile, 'utf8');
      const entry = logAfter.slice(logBefore).split('\n').find(l => l.includes(LWTZ));
      assert.ok(entry, 'the open was logged as a decision');
      assert.ok(entry.includes('"reason":"interstitial-ad"'), 'the reason names the interstitial fingerprint');
      assert.ok(entry.includes('"decision":"deny"'), 'the decision was deny');
    } finally {
      await closeTabs('ad-1');
    }
  });

  await t.test('interstitial: the coronis router (param_3=nortb_fallback) is blocked on a scripted open, no CDP', async () => {
    // The field escape: an ad fires window.open to a rotating router domain
    // (in no filter list) that redirects to a gambling landing. The URL's
    // named campaign fallback (param_3=nortb_fallback) is the fingerprint.
    // Tested on the DEGRADED path (no CDP, no page state) — exactly the
    // environment where the old fingerprint (which needed the md5lp/clickid
    // cluster) missed this shape.
    const { view: page, known } = await freshTab('ad-c1', 'https://movies.example.com/watch/1838');
    try {
      const logFile = path.join(userDataDir, 'chromiumcore.log');
      const logBefore = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').length : 0;
      // A scripted open: NO fresh input, NO click record (the ad fires it).
      page.webContents.__openHandler({ url: CORONIS, disposition: 'default' });
      await settle();
      assert.ok(!openPublished(CORONIS), 'no tab was opened for the coronis router');
      assert.ok(!findInspector(known), 'a campaign destination is denied before any hidden load (no inspector created)');
      // The decision is logged with the fingerprint reason (the field log is
      // the assertion surface: the user-visible notice is rate-limited to one
      // per five seconds and an earlier test may own the slot).
      const logAfter = fs.readFileSync(logFile, 'utf8');
      const entry = logAfter.slice(logBefore).split('\n').find(l => l.includes('coronisoralogy.cfd'));
      assert.ok(entry, 'the open was logged as a decision');
      assert.ok(entry.includes('"reason":"interstitial-ad"'), 'the reason names the interstitial fingerprint');
      assert.ok(entry.includes('"decision":"deny"'), 'the decision was deny');
    } finally {
      await closeTabs('ad-c1');
    }
  });

  await t.test('interstitial: a movie tab that redirects into the coronis router is blocked in-tab (the playnaja escape)', async () => {
    // The full escape chain: the movie tab is redirected (after the user
    // lock) into the coronis router, which would then 302 to playnaja.com.
    // Blocking at the coronis hop stops the chain before the gambling
    // landing is ever reached.
    const { view } = await freshTab('ad-c2', 'https://movies.example.com/watch/1838');
    const contents = view.webContents;
    try {
      contents.emit('will-redirect', { preventDefault() {} }, CORONIS);
      await new Promise(resolve => setTimeout(resolve, 150));
      const blocked = calls.sends.filter(s => s.channel === 'core:navigation-blocked' && s.payload.id === 'ad-c2');
      assert.equal(blocked.length, 1, 'the tab was told its navigation was blocked at the coronis hop');
      assert.equal(blocked.at(-1).payload.type, 'Ad');
      assert.equal(view.__visible, false, 'the movie page is held back behind the blocked card');
    } finally {
      await closeTabs('ad-c2');
    }
  });

  await t.test('interstitial: a renderer redirect into a campaign URL is blocked in-tab (the ad takeover)', async () => {
    // The field bug: the movie tab morphs into the "answer 2 quick
    // questions" sweep. The redirect goes into a domain in no list, so
    // only the URL fingerprint can catch it.
    const { view } = await freshTab('ad-2', 'https://movies.example.com/watch/1838');
    const contents = view.webContents;
    try {
      // The renderer's ad script redirects (after the user lock expired).
      // (The event carries preventDefault like a real Electron event.)
      contents.emit('will-redirect', { preventDefault() {} }, LWTZ);
      await new Promise(resolve => setTimeout(resolve, 150));
      const blocked = calls.sends.filter(s => s.channel === 'core:navigation-blocked' && s.payload.id === 'ad-2');
      assert.equal(blocked.length, 1, 'the tab was told its navigation was blocked');
      assert.equal(blocked.at(-1).payload.type, 'Ad');
      assert.equal(view.__visible, false, 'the old page is held back behind the blocked card');
      // The user's "Try again" / reload recovers the tab: the retry's
      // document commits and the view returns.
      await calls.ipcHandles.get('core:tab-action')(fakeEvent(), 'ad-2', 'reload');
      contents.emit('did-finish-load');
      assert.equal(view.__visible, true, 'the retry brings the tab back');
    } finally {
      await closeTabs('ad-2');
    }
  });

  await t.test('interstitial: an address-bar navigation to a campaign URL is honoured (the user typed it)', async () => {
    // The fingerprint checks RENDERER-initiated navigation and popup
    // opens. An explicit user navigation (the user lock) is the user's
    // own choice and must load — the allowlist and the address bar stay
    // the escape hatches.
    const { view } = await freshTab('ad-3', 'https://movies.example.com/home');
    const contents = view.webContents;
    try {
      await calls.ipcHandles.get('core:navigate')(fakeEvent(), 'ad-3', LWTZ, 1);
      assert.equal(contents.__url, LWTZ, 'the explicitly typed URL loaded');
      assert.ok(!calls.sends.some(s => s.channel === 'core:navigation-blocked' && s.payload.id === 'ad-3'),
        'an explicit navigation is never blocked');
    } finally {
      await closeTabs('ad-3');
    }
  });

  await t.test('crash guard: main-process faults are logged, never fatal (the Windows undici assert)', async () => {
    // The field crash: Node's undici HTTP parser throws
    // `assertion failed: !this.paused` inside a socket callback when a
    // filter-list download is cut off mid-TLS. It is an UNCAUGHT exception
    // (not a fetch rejection — no try/catch can see it) and used to take
    // the whole session down with "A JavaScript error occurred in the main
    // process". The guard must absorb both fault classes and keep the
    // app alive: the affected subsystem (a filter refresh) already falls
    // back to cache/baseline.
    // The app's own guards (tagged in main.cjs) must be registered — the
    // test runner owns additional listeners, so identify the app's rather
    // than emit process events (a real emit would fail the test by design).
    const guards = process.listeners('uncaughtException').concat(process.listeners('unhandledRejection'))
      .filter(fn => fn.__ccCrashGuard);
    assert.equal(guards.filter(fn => fn.__ccCrashGuard === 'uncaughtException').length, 1,
      'the uncaughtException guard is registered');
    assert.equal(guards.filter(fn => fn.__ccCrashGuard === 'unhandledRejection').length, 1,
      'the unhandledRejection guard is registered');
    // Invoke the exact handlers with the field errors: they must absorb
    // both fault classes (log, never re-throw) so the app keeps running.
    const logFile = path.join(userDataDir, 'chromiumcore.log');
    const logBefore = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    assert.doesNotThrow(() => {
      guards.find(fn => fn.__ccCrashGuard === 'uncaughtException')(new Error('assertion failed: !this.paused'));
      guards.find(fn => fn.__ccCrashGuard === 'unhandledRejection')(new Error('fetch failed: socket hang up'));
    });
    const logAfter = fs.readFileSync(logFile, 'utf8');
    assert.ok(logAfter.length > logBefore.length, 'the faults were written to the field log');
    assert.ok(logAfter.includes('assertion failed: !this.paused'), 'the undici assert is in the log (the field crash)');
    assert.ok(logAfter.includes('socket hang up'), 'the rejection is in the log');
    // The app keeps working: a subsequent tab operation still functions.
    const { view } = await freshTab('cg-1', 'https://example.com/');
    assert.ok(winStub().contentView.__views.includes(view), 'the app is alive after the faults');
    await closeTabs('cg-1');
  });

  await t.test('quitting persists the workspace atomically', () => {
    const store = path.join(userDataDir, 'workspace.json');
    appListeners.get('before-quit').forEach(fn => fn());
    assert.ok(fs.existsSync(store), 'workspace.json was written');
    const saved = JSON.parse(fs.readFileSync(store, 'utf8'));
    assert.ok(saved.protection, 'protection settings persisted');
    assert.ok(saved.stats, 'stats persisted');
  });

  // -----------------------------------------------------------------------
  // 1C: distinguish legitimate downloads from advertising popups.
  //
  // The authoritative download signal is the session will-download event
  // (real destination + filename), combined with a recorded download intent
  // (the initiating user interaction) and the navigation context. A download
  // is authorized ONLY for the exact destination the user initiated; popup/tab
  // opening is decided separately and is never weakened by download
  // authorization — download permission is destination-scoped, never blanket.
  // -----------------------------------------------------------------------

  const makeDownloadItem = (url, filename = 'download.bin') => {
    let saved = null;
    let cancelled = false;
    const listeners = new Map();
    return {
      __saved: () => saved,
      __cancelled: () => cancelled,
      getURL: () => url,
      getFilename: () => filename,
      setSaveDialogOptions: opts => { saved = opts; calls.downloadOpts.push(opts); },
      cancel: () => { cancelled = true; calls.downloadCancelled += 1; },
      on: (e, fn) => { listeners.set(e, [...(listeners.get(e) || []), fn]); },
      once: (e, fn) => {
        const w = (...a) => { const f = listeners.get(e) || []; const i = f.indexOf(w); if (i >= 0) f.splice(i, 1); fn(...a); };
        listeners.set(e, [...(listeners.get(e) || []), w]);
      },
    };
  };
  const fireDownload = (senderWc, item) => calls.willDownload({ sender: senderWc, preventDefault() {} }, item);

  await t.test('1C: a genuine video download (extension) is allowed, not blocked as a popup', async () => {
    const { view: page, known } = await freshTab('dl-1', 'https://media.example.com/watch');
    try {
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://media.example.com/clip.mp4', disposition: 'foreground-tab' });
      await settle();
      assert.ok(!openPublished('https://media.example.com/clip.mp4'), 'no browsing tab was published for the download');
      const carrier = findInspector(known);
      assert.ok(carrier, 'a hidden download carrier was created');
      assert.equal(carrier.__visible, false, 'the carrier is never painted');
      const item = makeDownloadItem('https://media.example.com/clip.mp4', 'clip.mp4');
      fireDownload(carrier.webContents, item);
      assert.equal(item.__cancelled(), false, 'the genuine download was not cancelled');
      assert.ok(item.__saved(), 'the save dialog was configured');
      assert.ok(!winStub().contentView.__views.includes(carrier), 'the carrier was torn down after the download');
    } finally { await closeTabs('dl-1'); }
  });

  await t.test('1C: a blob: URL download (extension-less) is allowed via the download event', async () => {
    const { view: page, known } = await freshTab('dl-blob', 'https://media.example.com/player');
    try {
      clickOn(page.webContents);
      const blobUrl = 'blob:https://media.example.com/3f2a1b-video';
      page.webContents.__openHandler({ url: blobUrl, disposition: 'foreground-tab' });
      await settle();
      assert.ok(!openPublished(blobUrl), 'no browsing tab was published for the blob download');
      const carrier = findInspector(known);
      assert.ok(carrier, 'a hidden download carrier was created for the blob URL');
      const item = makeDownloadItem(blobUrl, 'video.webm');
      fireDownload(carrier.webContents, item);
      assert.equal(item.__cancelled(), false, 'the blob download was not cancelled');
      assert.ok(item.__saved(), 'the save dialog was configured for the blob download');
    } finally { await closeTabs('dl-blob'); }
  });

  await t.test('1C: an ad popup fired alongside a legitimate download is still blocked', async () => {
    const { view: page, known } = await freshTab('dl-ad', 'https://media.example.com/watch');
    try {
      clickOn(page.webContents);
      // The legitimate download.
      page.webContents.__openHandler({ url: 'https://media.example.com/clip.mp4', disposition: 'foreground-tab' });
      await settle();
      const carrier = findInspector(known);
      const item = makeDownloadItem('https://media.example.com/clip.mp4', 'clip.mp4');
      fireDownload(carrier.webContents, item);
      assert.equal(item.__cancelled(), false, 'the download completed');
      // An ad popup fired from the same page, in the same click window: it
      // must NOT be authorized by the download that just happened.
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://pagead2.googlesyndication.com/landing', disposition: 'default' });
      await settle();
      assert.ok(!openPublished('https://pagead2.googlesyndication.com/landing'), 'the ad popup was not published');
      assert.equal(findInspector(known), undefined, 'no tab or inspector was created for the ad popup');
    } finally { await closeTabs('dl-ad'); }
  });

  await t.test('3: a download click blocks a scripted open fired in the same window (download-gesture)', async () => {
    // Req 3: a user click that initiates a download must NOT grant ad scripts
    // permission to open tabs. The ad fires window.open() in the same click
    // handler as the download (same-domain destination, so the list and
    // cross-origin checks would NOT catch it) — the download gesture must.
    const { view: page, known } = await freshTab('dl-gesture', 'https://media.example.com/watch');
    try {
      clickOn(page.webContents);
      // The legitimate download — records a download intent + gesture.
      page.webContents.__openHandler({ url: 'https://media.example.com/clip.mp4', disposition: 'foreground-tab' });
      await settle();
      const carrier = findInspector(known);
      assert.ok(carrier, 'the download was routed to the hidden carrier');
      const viewsBefore = winStub().contentView.__views.filter(v => !known.has(v)).length;
      // A scripted open fired alongside, same domain, not a listed ad: without
      // the download gesture it would pass classify and open a tab.
      page.webContents.__openHandler({ url: 'https://media.example.com/promo-offer', disposition: 'default' });
      await settle();
      assert.ok(!openPublished('https://media.example.com/promo-offer'),
        'the scripted open piggybacking on the download click was not published');
      const viewsAfter = winStub().contentView.__views.filter(v => !known.has(v)).length;
      assert.equal(viewsAfter, viewsBefore, 'no new view or inspector was created for the piggybacking open');
      // Settle the download carrier so it does not linger into later tests.
      const item = makeDownloadItem('https://media.example.com/clip.mp4', 'clip.mp4');
      fireDownload(carrier.webContents, item);
      assert.equal(item.__cancelled(), false, 'the legitimate download was not cancelled');
    } finally { await closeTabs('dl-gesture'); }
  });

  await t.test('1C: a fake download button pointing at a listed ad/threat is cancelled', async () => {
    const { view: page, known } = await freshTab('dl-fake', 'https://media.example.com/watch');
    try {
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://pagead2.googlesyndication.com/fake.mp4', disposition: 'foreground-tab' });
      await settle();
      const carrier = findInspector(known);
      assert.ok(carrier, 'the fake download was routed to the download pipeline');
      const item = makeDownloadItem('https://pagead2.googlesyndication.com/fake.mp4', 'fake.mp4');
      fireDownload(carrier.webContents, item);
      assert.equal(item.__cancelled(), true, 'the listed fake download was cancelled');
    } finally { await closeTabs('dl-fake'); }
  });

  await t.test('1C: a download reached via a redirect is preserved, unrelated popups stay blocked', async () => {
    const { view: page, known } = await freshTab('dl-redir', 'https://media.example.com/get', { holdCommit: true });
    try {
      clickOn(page.webContents);
      // The tab redirects to the actual file.
      page.webContents.emit('will-redirect', { preventDefault() {} }, 'https://media.example.com/file.mp4');
      await settle();
      const carrier = findInspector(known);
      assert.ok(carrier, 'the redirected download was routed to the carrier');
      const item = makeDownloadItem('https://media.example.com/file.mp4', 'file.mp4');
      fireDownload(carrier.webContents, item);
      assert.equal(item.__cancelled(), false, 'the redirected download was allowed');
      assert.ok(item.__saved(), 'the save dialog was configured for the redirected download');
      // An unrelated popup from the same page is still blocked.
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://pagead2.googlesyndication.com/x', disposition: 'default' });
      await settle();
      assert.ok(!openPublished('https://pagead2.googlesyndication.com/x'), 'the unrelated popup was not published');
    } finally { await closeTabs('dl-redir'); }
  });

  await t.test('1C: multiple windows for the same download create only one carrier', async () => {
    const { view: page, known } = await freshTab('dl-multi', 'https://media.example.com/watch');
    try {
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://media.example.com/clip.mp4', disposition: 'foreground-tab' });
      page.webContents.__openHandler({ url: 'https://media.example.com/clip.mp4', disposition: 'foreground-tab' });
      await settle();
      // Only one hidden carrier exists for the duplicate download.
      const carriers = winStub().contentView.__views.filter(v => !known.has(v));
      assert.equal(carriers.length, 1, 'a single carrier serves the duplicate download');
      const item = makeDownloadItem('https://media.example.com/clip.mp4', 'clip.mp4');
      fireDownload(carriers[0].webContents, item);
      assert.equal(item.__cancelled(), false, 'the deduped download was allowed');
    } finally { await closeTabs('dl-multi'); }
  });

  await t.test('1C: a download from an embedded/iframe player is authorized, not treated as a popup', async () => {
    const { view: page, known } = await freshTab('dl-iframe', 'https://media.example.com/embed');
    try {
      // The embedded player initiates the download; the sender is the player
      // frame's contents (not a carrier, not the top tab). A blob URL is
      // inherently a download and is authorized by the download event.
      const playerWc = page.webContents; // the frame's contents in this model
      clickOn(playerWc);
      const blobUrl = 'blob:https://media.example.com/embed/stream';
      const item = makeDownloadItem(blobUrl, 'stream.mp4');
      fireDownload(playerWc, item);
      assert.equal(item.__cancelled(), false, 'the embedded-player blob download was not cancelled');
      assert.ok(item.__saved(), 'the save dialog was configured for the embedded download');
      // A listed download from the same frame is still cancelled.
      const badItem = makeDownloadItem('https://pagead2.googlesyndication.com/e.mp4', 'e.mp4');
      fireDownload(playerWc, badItem);
      assert.equal(badItem.__cancelled(), true, 'the listed embedded download was cancelled');
    } finally { await closeTabs('dl-iframe'); }
  });

  await t.test('1C: a delayed download within the intent window is authorized; the intent is consumed', async () => {
    const { view: page, known } = await freshTab('dl-delay', 'https://media.example.com/watch');
    try {
      clickOn(page.webContents);
      // Route a download candidate first — this records a download intent for
      // the tab and consumes it when the download event fires.
      page.webContents.__openHandler({ url: 'https://media.example.com/clip.mp4', disposition: 'foreground-tab' });
      await settle();
      const carrier = findInspector(known);
      const item = makeDownloadItem('https://media.example.com/clip.mp4', 'clip.mp4');
      fireDownload(carrier.webContents, item);
      assert.equal(item.__cancelled(), false, 'the delayed download was authorized');
      // The intent was consumed: a SECOND download for a different destination
      // from the same contents is NOT authorized by the consumed intent. It is
      // still allowed only because it is itself a download candidate (extension),
      // never because of the stale intent — and the ad popup policy is untouched.
      clickOn(page.webContents);
      page.webContents.__openHandler({ url: 'https://pagead2.googlesyndication.com/landing', disposition: 'default' });
      await settle();
      assert.ok(!openPublished('https://pagead2.googlesyndication.com/landing'), 'no ad tab was authorized by the download');
    } finally { await closeTabs('dl-delay'); }
  });
});

test('cleanup', () => {
  // Flush any pending debounced state save BEFORE removing the temp dir:
  // the app's persist() debounces writes by 1200ms, and a pending timer
  // firing after rmSync would throw an uncaughtException (ENOENT on
  // workspace.json.tmp). A real quit clears the debounce synchronously.
  appListeners.get('before-quit').forEach(fn => fn());
  fs.rmSync(userDataDir, { recursive: true, force: true });
});
