'use strict';

// ---------------------------------------------------------------------------
// ChromiumCore popup / popunder policy (v6 — browser-level input evidence).
//
// Pure module: no Electron imports, so the entire classification and state
// machine is unit tested in plain Node (popup-blocker.test.cjs). The main
// process feeds it:
//   - a `matchRequest(url, sourceUrl, type, group?)` predicate built from the
//     ad / threat engines,
//   - its OWN observation of real input events: keyboard via
//     before-input-event, mouse via before-mouse-event. These fire in the
//     browser's input pipeline BEFORE the page sees the event — real,
//     unspoofable, and independent of DevTools. A synthetic element.click()
//     is generated inside the renderer and never passes through this
//     pipeline, so it observes to nothing here;
//   - page-activation and per-frame window.open / click records read from
//     *isolated* JavaScript worlds (shared/popup-support.js, injected with
//     a CDP worldName so pages cannot observe, reset or fake the records —
//     and its listeners only accept isTrusted events, so a page cannot
//     even dispatch synthetic input to refresh them);
//   - the disposition Chromium reports for each window.open request;
//   - the time the open was REQUESTED (`atMs`). Every age is measured
//     against this — never against the time the (asynchronous, up to a few
//     seconds on ad-heavy pages) isolated-world state read finishes.
//     Measuring against "now" was one half of the "links refuse to click"
//     defect on pages like fmhy.net; the other half was that the main
//     process only observed KEYBOARD (before-input-event is keyboard-only
//     in Electron), so a real mouse click left no browser-level trace and
//     its evidence hinged entirely on the flaky CDP read. Both are fixed.
//
// Product requirement: an advertising tab or window must never become
// visible. So the policy never "allows and closes later" — an allowed open
// still has to pass commit verification in the main process (a hidden
// inspector navigates to the destination, follows redirects, and only the
// verified final URL is handed to the renderer as a tab).
//
// Trust model: pages can lie about anything inside their own world, so the
// decision never relies on page-visible state alone:
//   * activation age = min(isolated-world age, main-process input age),
//     both measured against the open-request time. The main-process age
//     comes from the browser's input pipeline (real keyboard and mouse
//     events) and works even when the CDP read fails; the isolated-world
//     age covers frames/devices the main process might not see and
//     counts isTrusted input only.
//   * The same split is the link/ad discriminator. A GENUINE link click
//     necessarily passes through the browser's input pipeline (it is the
//     click that opens the tab), so it always has fresh main-process
//     evidence — even on ad-heavy pages where the CDP read fails. A
//     scripted element.click() on a target=_blank anchor ALSO arrives as
//     a "foreground-tab" request (Chromium sets the disposition from the
//     target attribute, not from isTrusted), but it never passes through
//     the input pipeline and writes no isTrusted record — so it has NO
//     evidence and is blocked like any other unactivated open.
//   * the per-gesture quota is counted by the main process (one script-driven
//     window.open per user activation) and cannot be reset from the page;
//   * when there is NO activation evidence at all, the open is BLOCKED.
//     (There is no "degraded allow": a page the user never touched cannot
//     legitimately open a browsing context, and unlisted ad domains cannot
//     be told apart from legitimate ones by a blocklist anyway.)
//
// Attribution — which frame initiated an open — is precise, never "freshest
// record":
//   * a CLICK whose anchor href MATCHES the destination is the initiator
//     (that is the click the browser acted on) — for ANY disposition, in any
//     frame;
//   * a SCRIPTED open (any disposition but "foreground-tab") is attributed
//     to the window.open record (the call that caused it);
//   * a LINK open ("foreground-tab") is never attributed to a window.open
//     record: a target=_blank click does not call window.open, so a stale
//     window.open record from an ad iframe (its popup attempt was blocked,
//     but the record lingers for 3 s) is a DIFFERENT event. Attributing it
//     is what kept blocking legitimate site links after an ad popup fired.
//
// Frame policy:
//   * a SCRIPTED open from a cross-origin iframe (the standard ad-embed
//     pattern) is BLOCKED, even on a real click elsewhere on the page;
//   * a LINK CLICK inside a cross-origin iframe (an embedded third-party
//     widget with its own links) is allowed with commit verification, but a
//     page may only get ONE such click-open per REPEAT_WINDOW_MS — ad units
//     fire repeated click-throughs, a user rarely clicks two different
//     third-party iframe links within seconds. Same-origin iframe links are
//     part of the page and are treated like top-frame links.
//
// Rules:
//   1. Protection off / site allowlisted            -> allow (no verification
//      hold: the user explicitly paused protection for that site).
//   2. Destination matches an ad/threat filter       -> block.
//   3. "background-tab" (window.open 'background' — the classic popunder
//      primitive) -> block, even with a fresh gesture.
//   4. Tab budget exhausted                           -> block.
//   5. A second script popup from the same page within REPEAT_WINDOW_MS
//      (even with a fresh gesture each time) -> block, and report the
//      earlier popup's URL so the main process can close that tab.
//   6. Everything else requires a FRESH user gesture (real key/click input
//      within GESTURE_WINDOW_MS of the OPEN-REQUEST time — scrolling never
//      counts) and, for script-driven opens, stays within the per-activation
//      quota. This includes link clicks: a genuine link click always has
//      fresh browser-level mouse evidence (see trust model), while a
//      scripted element.click() on a target=_blank anchor — which the
//      browser reports the same way — has none, and is blocked.
//   7. Every other allowed open returns needsCommit: the main process
//      verifies the first committed main frame (after redirects) before the
//      tab chip is ever shown.
//
// Commit verdict (committedNavigationVerdict): a redirect into a listed
// ad/threat domain is always blocked, for every kind of open. The
// popunder domain-JUMP rule (open started on the opener's own registrable
// domain but committed on a different one) applies to SCRIPTED opens only:
// it is the window.open('')-then-location=ad primitive. A LINK CLICK that
// bounces across domains (a movie page redirecting to its player or a
// sister domain, google.com to accounts.google.com) is the user's chosen
// destination following the site's normal redirects — blocking it is what
// made "site links refuse to click".
// ---------------------------------------------------------------------------

// Known captcha / challenge providers (registrable domains). A click recorded
// in one of these frames is the user solving a challenge, and the top-frame
// scripted open that follows is (usually) the site's own continuation —
// sign-in, age check, payment — not the ad network borrowing the gesture.
// Those continuations must open; their destinations still pay the full commit
// verification, so an ad landing that borrows a real captcha is still caught
// when it commits.
const CAPTCHA_PROVIDERS = new Set(['google.com', 'recaptcha.net', 'hcaptcha.com', 'cloudflare.com', 'arkoselabs.com', 'challenge-platform.com']);
const GESTURE_WINDOW_MS = 1500;
// A page that fires more than one script popup inside this window — even
// with a fresh click for each — is an ad redirector, not a user workflow.
// The second open is blocked and the first one is closed by the main process.
const REPEAT_WINDOW_MS = 8000;
const OPENS_PER_ACTIVATION = 1;
const WATCH_TTL_MS = 30000;
const NO_ACTIVATION_MS = 999999999;

function getRegistrableDomain(input) {
  try {
    const hostname = new URL(input).hostname.replace(/^www\./, '').toLowerCase();
    try {
      const { getDomain } = require('tldts');
      const domain = getDomain(hostname);
      if (domain) return domain;
    } catch { /* keep the fallback */ }
    const labels = hostname.split('.');
    return labels.length > 2 ? labels.slice(-2).join('.') : hostname;
  } catch {
    return '';
  }
}

/** True when an anchor href and the destination it opened are the same URL. */
function sameAnchorHref(href, destination) {
  if (!href || !destination) return false;
  try {
    const a = new URL(href);
    const b = new URL(destination);
    a.hash = '';
    b.hash = '';
    return a.toString() === b.toString();
  } catch {
    return false;
  }
}

/**
 * Pick the per-frame record that initiated a given open — precisely:
 *   - a click whose anchor href MATCHES the destination is an exact
 *     attribution (that click is what the browser acted on): it catches the
 *     "sponsored link in a cross-origin ad iframe" pattern, and it
 *     attributes a top-frame link click to the top frame;
 *   - a scripted open (not "foreground-tab") is attributed to the freshest
 *     window.open record;
 *   - a link open with NO matching-href click has NO attribution: a stale
 *     window.open record from another frame is a different event, and the
 *     freshest-record heuristic misfired in practice — a user who clicked
 *     an ad element and then a site link within the record window had their
 *     site link blocked as an "ad-iframe" open. When no record matches, the
 *     (unspoofable) gesture check and commit verification decide instead.
 */
/**
 * Which frame action caused THIS open, and through which mechanism.
 *
 * Priority (the order matters — it is the fmhy.net fix):
 *   1. A click record whose href is exactly the destination: the user
 *      clicked THIS anchor. Ads react to user clicks (the ad iframe calls
 *      window.open milliseconds after the click), so without this rule the
 *      ad's open record could steal the attribution of the user's link —
 *      the exact failure that blocked legitimate site links.
 *   2. An open record (a window.open() call from a frame): direct evidence
 *      of a SCRIPTED open — even when the browser reported the open as a
 *      foreground tab (window.open with window features reports
 *      'foreground-tab'). Without this rule a cross-origin ad iframe's
 *      window.open could never be blocked under that disposition.
 *   3. A click record without an href match: the click was on a different
 *      anchor (or the href was not captured). Weak evidence; the gesture
 *      check below still gates it.
 *   4. Nothing: no attribution — the gesture check decides.
 *
 * Returns the record annotated with `via` ('open' | 'click') so the caller
 * can tell scripted opens from link clicks even under identical
 * dispositions.
 */
function pickAttribution({ url, pageState }) {
  const openRecord = pageState && pageState.open;
  const clickRecord = pageState && pageState.click;
  if (clickRecord && sameAnchorHref(clickRecord.href, url)) {
    return Object.assign({}, clickRecord, { via: 'click' });
  }
  if (openRecord) return Object.assign({}, openRecord, { via: 'open' });
  if (clickRecord) return Object.assign({}, clickRecord, { via: 'click' });
  return null;
}

function createPopupPolicy(options = {}) {
  const now = options.now || (() => Date.now());
  const matchRequest = options.matchRequest || (() => false);
  const getSettings = options.getSettings || (() => ({ protection: { enabled: true, popups: true }, allowlist: [] }));
  const maxTabs = options.maxTabs || 60;
  const isAllowedDomain = options.isAllowedDomain || (() => false);
  // Interstitial-ad URL detector (rotating ad domains that are never in the
  // filter lists — see electron/ad-signals.cjs). A high-precision
  // fingerprint of the campaign query-string, checked on the DESTINATION:
  // a listed-or-unlisted landing that carries the campaign machinery is an
  // ad no matter how it was opened. The allowlist/protection-off checks
  // below still run first: an explicit user choice always wins.
  const isInterstitialAd = options.isInterstitialAd || (() => false);
  const log = options.log || (() => {});

  // Main-process input tracking (unspoofable: it reflects OS-level input
  // events, and doubles as the per-gesture quota counter).
  const pageInput = new Map();
  // Repeat-popup tracking: webContents id -> { url, firstAt } of the last
  // allowed script popup from that page.
  const repeatOpeners = new Map();
  // Cross-origin click-open tracking: webContents id -> { firstAt } of the
  // last allowed LINK click from a cross-origin iframe on that page.
  const repeatCrossOriginClicks = new Map();
  // Download-gesture tracking: webContents id -> atMs of the last real
  // download the user initiated on that page. A download click grants the
  // page NO scripted-open permission: an ad script firing window.open() in
  // the same click handler (or a delayed setTimeout) must not be able to
  // piggyback on the download's fresh input and open an ad tab. The main
  // process records the gesture when it notes a download intent; any
  // scripted open from that activation within GESTURE_WINDOW_MS is blocked.
  const downloadGestures = new Map();

  function settingsOf() {
    const s = getSettings();
    return { protection: s.protection || {}, allowlist: s.allowlist || [] };
  }

  /** The main process reports input delivered to the page. Only key/click
   *  input grants popup activation: scrolling (mouseWheel), mouse movement
   *  and hover (mouseEnter/mouseLeave) are continuous and would let a page
   *  fire a popup on every position the user's cursor passed over — being
   *  present is not the same as intending to act. */
  function observeInput(contentsId, type) {
    if (!type || type === 'mouseMove' || type === 'mouseEnter' || type === 'mouseLeave' || type === 'keyUp' || type === 'mouseUp' || type === 'mouseWheel') return;
    const entry = pageInput.get(contentsId) || { lastInputAt: 0, opens: 0, observed: false };
    entry.lastInputAt = now();
    entry.opens = 0;
    entry.linkOpenUsed = false; // a fresh user action gets a fresh immediate slot
    entry.observed = true;
    pageInput.set(contentsId, entry);
  }

  /** True when THIS activation has not yet used its one immediate
   *  link-shaped open slot. The main process uses this as the fallback
   *  when the isolated-world records are unavailable (DevTools down): the
   *  first open of a real click may be the user's own link, so it keeps the
   *  immediate path; every further open of the same activation is treated
   *  as scripted (quota + verification) — an ad script that fires several
   *  window.open() calls in the user's click handler cannot take them all. */
  function firstGapLinkOpen(contentsId) {
    const entry = pageInput.get(contentsId);
    return !entry || entry.linkOpenUsed !== true;
  }

  /** Consume the activation's immediate slot (called when a link-shaped
   *  open is admitted to the immediate path). */
  function noteLinkOpenUsed(contentsId) {
    const entry = pageInput.get(contentsId) || { lastInputAt: 0, opens: 0, observed: false };
    entry.linkOpenUsed = true;
    pageInput.set(contentsId, entry);
  }

  /** Record that the user just initiated a DOWNLOAD on this contents. The
   *  download click is a real gesture, but it authorizes the download only —
   *  it grants the page NO permission to open browsing contexts, so any
   *  scripted open fired alongside (same click handler or a delayed timer)
   *  is blocked by classifyWindowOpen while this gesture is active. */
  function noteDownloadGesture(contentsId) {
    if (contentsId == null) return;
    downloadGestures.set(contentsId, now());
  }

  /**
   * Classify a window.open / target=_blank request.
   * @param {object} p
   * @param {string} p.url          destination (already validated http/https)
   * @param {string} p.sourceUrl    the page that opened it
   * @param {string} p.disposition  "default" | "foreground-tab" | "background-tab"
   *                                   ("new-window" | "other" behave like
   *                                   "default"). "foreground-tab" is how
   *                                   Chromium reports a user link click —
   *                                   and a scripted element.click() on a
   *                                   target=_blank anchor — so the
   *                                   evidence rules (module header) are
   *                                   what tell the two apart.
   * @param {number} p.tabCount     external tabs currently open
   * @param {object|null} p.pageState { ageMs, open, click } from the isolated
   *                                   worlds, or null when CDP is unavailable.
   *                                   `ageMs` is measured against the open
   *                                   request time (the main process
   *                                   computes it from raw timestamps).
   *                                   `open` = { t, isTop, crossOrigin, ... }
   *                                   of the freshest window.open record;
   *                                   `click` = { t, isTop, crossOrigin,
   *                                   href, ... } of the freshest anchor
   *                                   click (target=_blank never calls
   *                                   window.open, so this is the only
   *                                   record of that path).
   * @param {number} p.contentsId
   * @param {number} [p.atMs]       when the open was REQUESTED. All ages are
   *                                 measured against this, not against the
   *                                 time this function runs (the isolated-
   *                                 world read is asynchronous and can take
   *                                 seconds on ad-heavy pages — measuring
   *                                 against "now" is what starved fresh
   *                                 clicks of their gesture).
   * @param {boolean} [p.treatAsScripted] classify a link-shaped disposition
   *                                 as scripted (see isLinkClick above).
   * @returns {{ allowed: boolean, reason: string, needsCommit?: boolean, earlierUrl?: string }}
   */
  function classifyWindowOpen(p) {
    const { url, sourceUrl, disposition, tabCount, pageState, contentsId } = p;
    const atMs = typeof p.atMs === 'number' ? p.atMs : now();
    const { protection, allowlist } = settingsOf();
    // `treatAsScripted`: the main process uses the isolated-world records to
    // decide whether a link-shaped ("foreground-tab") open is really a link
    // click. When it cannot confirm one (a window.open() record instead, or
    // no records at all), it classifies the open as scripted so the
    // per-activation quota, the repeat-popup rule and the hidden
    // verification all apply — the disposition alone is not evidence.
    const isLinkClick = disposition === 'foreground-tab' && p.treatAsScripted !== true;

    if (!protection.enabled || protection.popups === false) return { allowed: true, reason: 'protection-off', needsCommit: false };
    if (isAllowedDomain(sourceUrl, allowlist)) return { allowed: true, reason: 'allowlisted', needsCommit: false };

    if (matchRequest(url, sourceUrl, 'popup') || matchRequest(url, sourceUrl, 'main_frame')) {
      return { allowed: false, reason: 'listed-destination', needsCommit: false };
    }
    // The unlisted case: rotating interstitial-ad domains are in NO filter
    // list, but their landing URLs carry a fixed campaign-parameter
    // fingerprint (see electron/ad-signals.cjs). A campaign-shaped
    // destination is an ad whether it arrived as a link click, a scripted
    // open or a redirect. Checked here (after the lists) so a destination
    // that IS listed keeps its 'listed-destination' reason for the stats.
    if (isInterstitialAd(url)) {
      return { allowed: false, reason: 'interstitial-ad', needsCommit: false };
    }
    // A hidden background tab is never a user workflow.
    if (disposition === 'background-tab') {
      return { allowed: false, reason: 'background-tab', needsCommit: false };
    }
    // DOWNLOAD-GESTURE BLOCK: the user just initiated a download on this
    // page. That click is a real gesture, but it authorizes the download
    // only — it grants the page NO permission to open browsing contexts. An
    // ad script that fires window.open() in the same click handler (or a
    // delayed setTimeout) would otherwise piggyback on the download's fresh
    // input and slip past the gesture check; this blocks every scripted open
    // from that activation while the download gesture is active. Link-click
    // opens never reach here (they take the immediate path on positive click
    // evidence), and a download-shaped open is routed to the hidden-download
    // pipeline before classify is ever called.
    const downloadGestureAt = downloadGestures.get(contentsId);
    if (downloadGestureAt !== undefined && atMs - downloadGestureAt <= GESTURE_WINDOW_MS) {
      return { allowed: false, reason: 'download-gesture', needsCommit: false };
    }
    // Frame attribution: which frame's action caused THIS open. Two
    // mechanisms open tabs:
    //   * a scripted window.open      -> the `open` record in that frame;
    //   * a target=_blank anchor click -> the `click` record (window.open is
    //     NOT called; the browser opens the tab directly).
    const attribution = pickAttribution({ url, pageState });
    if (attribution && attribution.crossOrigin === true) {
      if (attribution.via === 'open' || !isLinkClick) {
        // A scripted window.open from a cross-origin iframe is the canonical
        // ad-embed pattern — it never opens, even on a real click elsewhere
        // and even when the browser reports it as a foreground tab. (The
        // href-matched click record above already took priority, so this
        // only fires when the open's own evidence says "ad".)
        return { allowed: false, reason: 'ad-iframe', needsCommit: false };
      }
      // A LINK click inside a cross-origin iframe: an embedded third-party
      // widget with its own links is legitimate (commit verification still
      // vets the destination), but a page that gets more than one such
      // click-open inside the window is an ad unit firing click-throughs.
      const repeatClick = repeatCrossOriginClicks.get(contentsId);
      if (repeatClick && atMs - repeatClick.firstAt < REPEAT_WINDOW_MS) {
        return { allowed: false, reason: 'repeat-cross-origin-click', needsCommit: false };
      }
    }
    // CAPTCHA-GATED POPUP: the user's most recent real click happened in a
    // THIRD-PARTY iframe (a reCAPTCHA checkbox is the canonical shape) and
    // a top-frame script is now opening a window. Ad networks gate popups
    // behind captcha completion to borrow a genuine user gesture: the open
    // record looks scripted-with-fresh-input, and the destination names
    // itself (window.open('https://adnet/…') commits to adnet, so intended
    // === final and the domain-fidelity rule cannot see it). A scripted
    // open FROM the widget's own frame is already blocked above
    // (ad-iframe); a user who clicked a LINK in a third-party widget is a
    // link click and never reaches this classify (exact-href routing).
    if (!isLinkClick) {
      const openRecord = pageState && pageState.open;
      const clickRecord = pageState && pageState.click;
      // The click frame is a known captcha provider: the user just solved a
      // challenge and this open is the site's own continuation. Not gated —
      // but the normal activation + commit-verification rules still apply
      // below, so an ad landing that borrowed the captcha is caught there.
      const captchaFrame = !!(clickRecord && typeof clickRecord.frameHost === 'string' &&
        CAPTCHA_PROVIDERS.has(getRegistrableDomain('https://' + clickRecord.frameHost)));
      if (openRecord && openRecord.crossOrigin !== true && !captchaFrame &&
          clickRecord && clickRecord.crossOrigin === true &&
          typeof clickRecord.t === 'number' && typeof openRecord.t === 'number' &&
          clickRecord.t <= openRecord.t + 2000) {
        return { allowed: false, reason: 'gated-popup', needsCommit: false };
      }
    }
    if (tabCount >= maxTabs) return { allowed: false, reason: 'tab-budget', needsCommit: false };

    // Repeat rule (SCRIPTED opens only): this page already got a script
    // popup through inside the window. Ad redirectors fire one popup per
    // user action, so a second script open from the same page is unwanted:
    // block it and report the earlier popup's URL so the main process can
    // close that tab too. Link-shaped opens (foreground-tab) never set
    // repeatOpeners — even when CDP is unavailable and they fall through
    // the scripted path, they are user-navigation-shaped, and a fresh
    // click must not be swallowed by the previous activation's popup.
    const repeat = repeatOpeners.get(contentsId);
    if (disposition !== 'foreground-tab' && repeat && atMs - repeat.firstAt < REPEAT_WINDOW_MS) {
      return { allowed: false, reason: 'repeat-popup', needsCommit: false, earlierUrl: repeat.url };
    }

    const entry = pageInput.get(contentsId) || { lastInputAt: 0, opens: 0, observed: false };
    if (!isLinkClick) entry.opens += 1; // every script-driven attempt consumes quota until a fresh gesture
    pageInput.set(contentsId, entry);

    // Activation evidence: the freshest of the isolated-world clock (real,
    // isTrusted input only) and the main-process input observation (real
    // key/mouse events from the browser's input pipeline — unspoofable,
    // and present even when the CDP read fails), both measured against the
    // moment the open was requested.
    let age = NO_ACTIVATION_MS;
    if (pageState && typeof pageState.ageMs === 'number') age = Math.min(age, pageState.ageMs);
    if (entry.lastInputAt) age = Math.min(age, atMs - entry.lastInputAt);

    if (age >= NO_ACTIVATION_MS) {
      // No input seen by the main process, no activation seen in the page:
      // there is no proof this is user-driven. Default to deny — a page the
      // user never interacted with does not get browsing contexts, whether
      // or not the destination looks familiar. This is also what stops a
      // scripted element.click() on a target=_blank anchor: the browser
      // reports it as a "foreground-tab" open, but no REAL input passed
      // through the browser's input pipeline and no isTrusted record was
      // written — it has no evidence behind it.
      return { allowed: false, reason: 'no-gesture', needsCommit: false };
    }

    if (age <= GESTURE_WINDOW_MS && entry.opens <= OPENS_PER_ACTIVATION) {
      if (!isLinkClick) repeatOpeners.set(contentsId, { url, firstAt: atMs });
      if (isLinkClick && attribution && attribution.crossOrigin === true) {
        repeatCrossOriginClicks.set(contentsId, { firstAt: atMs });
      }
      // The allow is provisional: the main process verifies the first
      // committed main frame (following redirects) before any tab chip is
      // created, so a redirect-to-ad can never flash on screen.
      return { allowed: true, reason: isLinkClick ? 'link-click' : 'user-gesture', needsCommit: true };
    }
    return { allowed: false, reason: age <= GESTURE_WINDOW_MS ? 'popup-chain' : 'no-gesture', needsCommit: false };
  }

  function forget(contentsId) {
    pageInput.delete(contentsId);
    repeatOpeners.delete(contentsId);
    repeatCrossOriginClicks.delete(contentsId);
    downloadGestures.delete(contentsId);
  }

  /** True when REAL input (click/key) was observed on this contents within
   *  the gesture window — the synchronous, CDP-independent half of the
   *  gesture check. The main process uses it to decide a genuine link
   *  click WITHOUT waiting for the isolated-world state read (which can
   *  take seconds on ad-heavy pages): every genuine click necessarily
   *  passed through the browser's input pipeline, so if no input was seen
   *  here, the open is not user-driven and can be denied immediately. */
  function freshInput(contentsId, atMs) {
    const entry = pageInput.get(contentsId);
    if (!entry || !entry.lastInputAt) return false;
    const stamp = typeof atMs === 'number' ? atMs : now();
    return stamp - entry.lastInputAt <= GESTURE_WINDOW_MS;
  }

  return {
    GESTURE_WINDOW_MS,
    REPEAT_WINDOW_MS,
    OPENS_PER_ACTIVATION,
    WATCH_TTL_MS,
    classifyWindowOpen,
    observeInput,
    freshInput,
    firstGapLinkOpen,
    noteLinkOpenUsed,
    noteDownloadGesture,
    forget,
    getRegistrableDomain,
  };
}

/**
 * Verdict for a committed main frame, used by the hidden inspector in the
 * main process (and as a fallback watch for opens that could not be
 * verified in time). Pure: no state, fed by the caller.
 *
 * @param {object} p
 * @param {string} p.intendedUrl   the URL the open originally requested
 * @param {string} p.openerUrl     the page that opened it
 * @param {string} p.finalUrl      the URL the main frame actually committed to
 * @param {function} p.matchRequest (url, sourceUrl, type, group?) => bool
 * @param {number} p.nowMs
 * @param {number} p.createdAt     when the open was requested
 * @param {boolean} [p.viaLinkClick] true when the open was a user LINK click
 *   (the destination is the user's choice). The popunder domain-jump rule
 *   then does NOT apply: a page may legitimately redirect the user across
 *   registrable domains (player/CDN/sister domains). Scripted keeps are
 *   still vetted against the filter lists above.
 * @param {function} [p.isInterstitialAd] (url) => bool — the campaign-URL
 *   fingerprint (electron/ad-signals.cjs). Applied to BOTH the intended and
 *   the final URL: the intended one is the click/open request (an ad network
 *   that names its own landing at request time is already caught), and the
 *   final one catches the redirect into a campaign URL. Unlike the domain
 *   jump rule this applies to LINK CLICKS too — a user who clicks through
 *   into an interstitial still does not want to browse it.
 * @returns {{ block: boolean, reason: string, type: 'Ad'|'Threat'|'Pop-up'|null }}
 */
function committedNavigationVerdict(p) {
  const { intendedUrl, openerUrl, finalUrl, matchRequest, nowMs, createdAt } = p;
  const viaLinkClick = p.viaLinkClick === true;
  if (nowMs - createdAt > WATCH_TTL_MS) return { block: false, reason: 'expired', type: null };

  const isInterstitialAd = typeof p.isInterstitialAd === 'function' ? p.isInterstitialAd : null;
  if (isInterstitialAd && (isInterstitialAd(finalUrl) || isInterstitialAd(intendedUrl))) {
    return { block: true, reason: 'interstitial-ad', type: 'Ad' };
  }

  if (matchRequest(finalUrl, intendedUrl, 'main_frame') || matchRequest(finalUrl, openerUrl, 'main_frame')) {
    const threat = matchRequest(finalUrl, intendedUrl, 'main_frame', 'threats') || matchRequest(finalUrl, openerUrl, 'main_frame', 'threats');
    return { block: true, reason: 'listed-redirect', type: threat ? 'Threat' : 'Ad' };
  }
  // Scripted opens only. A user link click is exempt (see viaLinkClick):
  // the destination is the user's choice and sites redirect across
  // domains normally. For window.open() there is no such freedom:
  //   * the classic popunder: the open starts on the opener's own domain
  //     (window.open('')) and the committed frame jumped elsewhere;
  //   * the ad redirector: window.open('https://innocent-redirector.com/…')
  //     — a domain that is NOT the opener's — and that URL 302s to the ad
  //     before the first commit.
  // Both are the same shape: the committed frame is on a registrable domain
  // that is neither the one the open was asked about nor the opener's own.
  if (!viaLinkClick) {
    const intendedDomain = getRegistrableDomain(intendedUrl);
    const openerDomain = getRegistrableDomain(openerUrl);
    const finalDomain = getRegistrableDomain(finalUrl);
    if (finalDomain !== '' && finalDomain !== intendedDomain && finalDomain !== openerDomain &&
        (intendedDomain !== '' || openerDomain !== '')) {
      return { block: true, reason: 'popunder', type: 'Pop-up' };
    }
  }
  return { block: false, reason: 'accepted', type: null };
}

module.exports = { createPopupPolicy, getRegistrableDomain, committedNavigationVerdict, pickAttribution, sameAnchorHref };
