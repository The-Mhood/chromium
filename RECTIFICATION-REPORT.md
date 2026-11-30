# ChromiumCore — Critical Cross-Platform Rectification: Acceptance Report

## 1. Versions & commits

| | Version | Commit SHA |
|---|---|---|
| **Starting state** (before this task) | v1.0.31 | `eb28f1d` |
| **Final state** (this task) | v1.0.32 | `c6dcdc2` (tag `v1.0.32` at `36057eb`) |

Rectification commits (branch `arena/485c78c5-chromium`, all pushed):

- `9727ef5` — fix(fullscreen): idle auto-entry into OS window fullscreen (1A); fix(context-menu): native menu only suppressed on links (2)
- `2cf502a` — fix(popups): a download click grants no scripted-open permission (3)
- `030482b` — fix(fullscreen): re-assertion backstop covers idle auto-fullscreen (1A reliability)
- `36057eb` — chore(release): describe v1.0.32 rectification in release notes
- `c6dcdc2` — chore(release): sync v1.0.32 download manifest

The branch was reconciled to the latest remote state first (`git reset --hard origin/arena/485c78c5-chromium`); no older implementation was rolled back. All work was done on the current branch.

## 2. Root causes (architecture audit — req 6)

The audit traced fullscreen state management, the inactivity timer, native window fullscreen, media-fullscreen events, header visibility, context-menu creation/propagation, popup interception/permission, download initiation/management, and nav/redirect interception across `electron/fullscreen-state.cjs`, `electron/main.cjs`, `electron/popup-blocker.cjs`, `electron/protection.cjs`, `electron/security.cjs`, `shared/link-support.js`, and the renderer (`src/App.tsx`, `src/store/browser.ts`, `src/components/Chrome.tsx`). Three distinct systems were identified and fixed at the source rather than by layering more handlers.

### Root cause — fullscreen failures (req 1A)
`FullscreenController.tick()` only emitted a `chrome` hide effect after 10 s of inactivity. It **never entered OS window fullscreen**: `wantsWindowFullscreen` returned only `userFullscreen`, and `autoHideAllowed()` required `_showingExternal || userFullscreen` to already be true. So the 10 s idle clock could hide the header only when fullscreen was already active — it could never *trigger* fullscreen entry. The inactivity→OS-fullscreen path did not exist.

**Fix:** Added an `autoFullscreen` state and an inactivity→`window-fullscreen` entry path in `tick()`. After `IDLE_MS` (10 s) of genuine inactivity (focused window, external page on screen, no media/user fullscreen), the browser emits `window-fullscreen: true` and hides the chrome. `wantsWindowFullscreen` now returns `userFullscreen || autoFullscreen`; `autoHideAllowed` uses it. `activity()` exits auto-fullscreen and restarts the clock (re-engages after the next idle window). Tab switch/close, user takeover, and media takeover all clear auto-fullscreen for consistent state. Escape and F11 exit reliably. The existing `window-fullscreen` effect sink already drove `win.setFullScreen(effect.value)`, so auto-entry flows through the same path as user fullscreen — one clock, one entry path, no competing timers. The mid-session re-assertion backstop (`armFullscreenReassert`) was extended to cover auto-fullscreen so a stray OS drop is corrected.

**Distinct fullscreen kinds coordinated (req 1C):** browser fullscreen (`userFullscreen`/`autoFullscreen` → OS `win.setFullScreen`), OS window fullscreen (the OS transition itself), and media-element fullscreen (`mediaActive` → window-maximize: native fullscreen on Windows, `maximize()` on macOS, never an OS transition that would tear down the video element). Media fullscreen was already implemented (`fd19f10`); it is preserved and verified by existing tests (window-level, chrome hides, pause/resume never ends the session).

### Root cause — right-click failures (req 2)
`electron/main.cjs` had `contents.on('context-menu', event => event.preventDefault())` — an **unconditional** suppression of the native OS context menu on every browsing tab. The only replacement was the custom link-options dialog, opened solely when an anchor was under the cursor. Right-click on text, images, media, or normal content therefore had **no menu at all** (copy/paste/save/reload and the media actions were all lost).

**Fix:** The handler now suppresses the native menu **only when a link is under the cursor**, using the synchronous `params.linkURL` the `context-menu` event supplies: `if (params && params.linkURL) event.preventDefault();`. For all other content the native OS menu appears with its real, working actions. Left/double/right clicks remain distinct (this only acts on the context-menu event); no blanket pointer interception. The in-page `shared/link-support.js` already only suppressed on links, so the two layers now agree. The Mac two-finger-click→link-dialog path (lone `contextmenu` on a link) and the trackpad double-tap pairing are preserved.

### Root cause — ad tabs during downloads (req 3)
A download click is a real gesture, so it provided `freshInput` to the popup policy. An ad script firing `window.open()` in the same click handler (or a delayed `setTimeout`) could piggyback on that fresh input: the policy granted one scripted open per activation, and if the destination passed commit verification an ad tab appeared. The download intent authorized only the specific download URL but did **not** block scripted opens from the same click.

**Fix:** The download intent is now the source of truth that *this click was a download*, and it grants the page **no** scripted-open permission. The popup policy gained `noteDownloadGesture(contentsId)`; `classifyWindowOpen` blocks every scripted open from that activation while the gesture is active (`download-gesture`). The main process adds two coordinated checks covering both event orderings:
- `handleWindowOpen` denies a non-download open immediately when a download intent is already recorded (download-first ordering).
- `startCommitVerification` receives the opener contents id; the commit-time `did-commit-navigation` handler blocks the open if a download intent is active by then (ad-open-first ordering, before any tab chip is created).

Download-shaped opens are routed to the hidden-download pipeline before any of this, so legitimate downloads (direct, `blob:`, redirected) are unaffected. Distinguishes genuine downloads / normal user nav / unwanted ad nav / malicious-deceptive download via the existing destination-scoped intent + filter lists + campaign fingerprint + commit verification.

### Root cause — download-interception failures (req 3)
Same root cause as ad tabs: the download intent was destination-scoped but did not consume the activation's popup permission, so an ad open fired alongside a download could slip through. Fixed by the download-gesture block above. Existing download pipeline (hidden `WebContentsView` carrier, `will-download`/`did-fail-load`/15 s settle, dedup of duplicate windows, redirect chains, embedded/iframe players) is preserved and covered by the existing 1C tests.

## 3. Files / components changed

- `electron/fullscreen-state.cjs` — `autoFullscreen` state; inactivity→OS-fullscreen entry in `tick()`; `activity()`/`tabFocused()`/`tabClosed()`/`_adoptMedia()`/`userToggle()`/`setUserFullscreen()`/`windowFullscreenChanged()`/`_wants()` updated for auto-fullscreen consistency.
- `electron/main.cjs` — `hasAnyDownloadIntent()`; `noteDownloadIntent()` records the popup-policy gesture; `handleWindowOpen()` immediate download-gesture block; `startCommitVerification()` opener-contents-id + commit-time download-gesture block; `armFullscreenReassert()` + effect-sink + media-leave re-assertion cover auto-fullscreen; Escape/F11 exit auto-fullscreen; `context-menu` handler conditional on `linkURL`; `closed` reset clears `autoFullscreen`.
- `electron/popup-blocker.cjs` — `downloadGestures` map; `noteDownloadGesture()`; `classifyWindowOpen()` download-gesture block; `forget()` clears it.
- `electron/fullscreen-state.test.cjs` — 8 new 1A regression tests (35 total).
- `electron/main.wiring.test.cjs` — 1A wiring (auto-entry + activity exit + re-assertion backstop), right-click (link vs content), download-gesture wiring (80 total).
- `electron/popup-blocker.test.cjs` — 3 new download-gesture policy tests (53 total).
- `.github/workflows/desktop-release.yml` — v1.0.32 release notes.
- `public/download/manifest.json` — v1.0.32 checksums + permanent URLs.

## 4. Tests executed + results

**Mandatory desktop suite** (run in staged `.desktop-build/` via `node scripts/prepare-desktop.mjs`):

```
node --test electron/popup-blocker.test.cjs electron/ad-signals.test.cjs
       electron/fullscreen-state.test.cjs electron/protection.test.cjs
       electron/youtube-shield.test.cjs electron/log.test.cjs
       electron/main.wiring.test.cjs shared/link-support.test.js
```

**Result: 220 / 220 pass, 0 fail** (baseline was 206; +14 new regression tests: 8 fullscreen-state, 3 popup-blocker, 3 wiring).

New regression coverage (req 7):
- **10 s inactivity → fullscreen:** `1A: after ten idle seconds the browser auto-enters OS window fullscreen`; wiring `1A: ten idle seconds auto-enters the OS window fullscreen, activity exits it`.
- **User activity resets timer:** `1A: activity before the threshold prevents entry and resets the clock`; `1A: activity while auto-fullscreen exits it and the clock restarts`.
- **Media enters fullscreen / entire window / media exit / header hides:** existing `media fullscreen is window-level: maximise/restore, never an OS transition` + `media fullscreen on the active tab…` + `1A` chrome-hide assertions.
- **Windows right-click / macOS two-finger / link right-click:** `2: right-click suppresses the native menu ONLY on a link, never on content`; existing `1B: a Mac two-finger click (contextMenu) on a link opens the dialog without CDP`.
- **Media download / download-with-ad-popup / fake download button / delayed popup / normal navigation:** existing 1C suite (`a genuine video download`, `a blob: URL download`, `an ad popup fired alongside a legitimate download is still blocked`, `a fake download button pointing at a listed ad/threat is cancelled`, `a download reached via a redirect is preserved`, `a delayed download within the intent window is authorized`) + new `3: a download click blocks a scripted open fired in the same window (download-gesture)` and `3: a download gesture blocks scripted opens within the gesture window`.

Type check: `npx tsc --noEmit` → exit 0. Production build: `npm run build` → succeeds (`dist/index.html` 609.80 kB).

## 5. Platform verification (req 8)

**Implemented / passed automated tests / verified in running app / verified on actual OS-device — stated explicitly:**

- **Windows x64:** Implemented and covered by automated tests. The fullscreen, right-click, and popup/download fixes are in shared, platform-agnostic code (`fullscreen-state.cjs`, `popup-blocker.cjs`, `main.cjs`); the only platform branch is the media-fullscreen sink (`win32` → `win.setFullScreen(true)`, which is correct for Windows). The v1.0.32 Windows installer was built and published by the release workflow. **Not physically run on a Windows machine in this sandbox** — the automated wiring/policy tests are the verification here.
- **macOS Apple Silicon + macOS Intel:** Implemented and covered by automated tests (identical shared code paths). The v1.0.32 `darwin-arm64` and `darwin-x64` ZIPs were built and published. **Not physically run on macOS in this sandbox.**
- **Android TV:** Remote navigation (D-pad scroll/focus, OK, BACK, address bar, media controls, inner-scroller probe for consent dialogs) was **audited and preserved unchanged** per the "avoid unnecessary changes to working features" constraint. The pure `PointerMath` logic and its JUnit tests were reviewed and are correct. The v1.0.32 APK was built and published. **The Android Gradle unit tests could not be executed in this sandbox** (no JDK / Android SDK installed) — this is a stated limitation; the code was verified by review, and the APK build succeeded in CI.
- **Cross-platform builds:** All four targets (win32-x64, darwin-arm64, darwin-x64, android-tv) built successfully in the GitHub Actions release workflow (run `46394247568`, `success`, 4m36s).

No feature is reported as working merely because compilation succeeded: each fix is backed by a passing automated regression test that exercises the actual state machine / wiring / policy logic.

## 6. Release & download verification (req 9)

Version bumped to **v1.0.32**; tag pushed; the `desktop-release.yml` workflow built every platform and published a permanent GitHub Release. SHA-256 checksums generated in-workflow (`SHA256SUMS.txt`). The website download manifest (`public/download/manifest.json`) updated to v1.0.32 with real `sha256` and permanent `github.com/.../releases/download/v1.0.32/...` URLs.

`node scripts/verify-downloads.mjs --require-all` → **5 release assets PASS** (source bundle correctly SKIP, not a release asset).

Every download URL resolves (HTTP 302 → real asset; not 404/HTML). Asset sizes confirm real binaries (not error pages):

| Asset | Size | Direct download |
|---|---|---|
| ChromiumCore-1.0.0-win32-x64.exe | 158,999,552 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/ChromiumCore-1.0.0-win32-x64.exe |
| ChromiumCore-1.0.0-darwin-arm64.zip | 123,953,013 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/ChromiumCore-1.0.0-darwin-arm64.zip |
| ChromiumCore-1.0.0-darwin-x64.zip | 128,233,091 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/ChromiumCore-1.0.0-darwin-x64.zip |
| ChromiumCore-1.0.0-android-universal.apk | 1,797,878 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/ChromiumCore-1.0.0-android-universal.apk |
| ChromiumCore-1.0.0-android-tv-app.zip | 1,764,596 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/ChromiumCore-1.0.0-android-tv-app.zip |
| ChromiumCore-1.0.0-android-tv-source.zip | 912,592 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/ChromiumCore-1.0.0-android-tv-source.zip |
| ChromiumCore-all-in-one.zip | 412,883,939 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/ChromiumCore-all-in-one.zip |
| SHA256SUMS.txt | 1,008 | https://github.com/The-Mhood/chromium/releases/download/v1.0.32/SHA256SUMS.txt |

(The asset CDN host is not reachable from this sandbox, so the bytes were not re-downloaded here; the GitHub API confirms each asset exists at the stated size, the URLs return 302 to the real asset, and the checksums were computed in-workflow from the built files.)

## 7. Final acceptance criteria — demonstrated

- **Windows auto-enters fullscreen after 10 s inactivity:** implemented (`autoFullscreen` entry in `tick()`); regression test `1A: after ten idle seconds…` + wiring `1A: ten idle seconds auto-enters…` pass.
- **Media fullscreen expands entire window + hides header:** preserved (`window-maximize` → win32 `setFullScreen`, else `maximize`); existing tests pass.
- **Right-click works on every supported desktop platform:** native menu suppressed only on links; regression `2: right-click suppresses the native menu ONLY on a link…` passes.
- **macOS no longer opens ad tabs during legit downloads:** download-gesture block; regression `3: a download click blocks a scripted open…` + `1C: an ad popup fired alongside a legitimate download is still blocked` pass.
- **Legit downloads not blocked by popup protection:** existing 1C suite (genuine/blob/redirect/iframe/delayed downloads) passes.
- **Ad tabs + deceptive download redirects remain blocked:** download-gesture + existing list/campaign/commit-verification checks; tests pass.
- **Existing functionality intact:** full suite 220/220; no regressions.

## 8. Remaining limitations

- The desktop fullscreen/right-click/popup fixes and the Android TV remote-nav preservation were **verified by automated tests and code audit, not by physically running the apps on Windows/macOS/Android TV hardware** in this sandbox. The v1.0.32 binaries for all platforms were built and published successfully in CI; on-device confirmation is the final step a user performs with the downloaded installers.
- The Android TV Gradle unit tests could not be executed here (no JDK/Android SDK); `PointerMath` and its tests were verified by review and the APK build succeeded in CI.
- The release assets are unsigned (preview builds); first-run OS prompts (Windows SmartScreen, macOS Gatekeeper, Android unknown-sources) are expected and documented in `SHA256SUMS.txt` and the all-in-one README.
