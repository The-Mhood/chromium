# Cross-Platform Rectification Audit — Windows & Android TV (Req 8)

_Branch `arena/485c78c5-chromium`, base `a6d48d7`, audited at HEAD `5b628f8`._
_Scope: audit **and** test all three platforms (macOS/Windows desktop, Android TV)
independently. No cross-substituting of verification categories. No new release
unless every platform undergoes regression testing, with unavailable
physical-device testing explicitly identified._

## 1. Verification categories (fixed — never substituted)

| Category | Meaning |
|---|---|
| **Implemented** | Code path exists in the tree for this platform/feature (read + traced). |
| **Automated-tested** | A runnable test asserts the behavior (Node suite / Android unit test). |
| **Tested in running app** | Exercised in a live app instance (not a unit stub). |
| **Physically verified on target** | Ran on the real OS/device. |
| **Not tested** | None of the above beyond a code read. |

A feature may hold **more than one** category, but a category on one platform
**never** transfers to another platform.

## 2. Shared-architecture map (Req C)

The desktop (Electron) and Android TV (WebView/Kotlin) are **mostly parallel
implementations** of the same design, not a single shared codebase. The only
true shared *runtime* component is the YouTube shield. Everything else is
duplicated logic with shared intent — a divergence risk, not a guarantee of
identical behavior.

| Component | Desktop source | TV source | Relationship |
|---|---|---|---|
| **YouTube ad shield** | `shared/youtube-shield.js` loaded by `electron/youtube-shield.cjs` → CDP `Page.addScriptToEvaluateOnNewDocument` | same file, packaged via `assets.srcDirs("src/main/assets","../../shared")` in `build.gradle.kts` | **SHARED** — single source of truth (`/*__CC_ALLOW__*/[]` placeholder embedded per-allowlist). |
| **Address / search resolution** | `shared/address.ts` `classifyAddress` (renderer) | `core/BrowserLogic.kt` `UrlInput.resolve` (Kotlin) | **PARALLEL, not shared.** Desktop handles IPv6, `localhost:port`, DNS-label/TLD rules; TV is a simpler regex (`DOMAIN_LIKE`). Divergence risk: `example.123` is a URL on TV but a search on desktop; IPv6 unsupported on TV. |
| **Popup / ad-signal blocking** | `electron/popup-blocker.cjs` + `electron/ad-signals.cjs` + `protection.cjs` | `MainActivity.kt` `shouldOverrideUrlLoading`/`onCreateWindow`/`blockIfNeeded` + `core/DomainBlocker.kt` | **PARALLEL.** Desktop uses CDP + isolated-world scripts + Electron input pipeline; TV uses WebView callbacks + a hidden attached-carrier view. Same intent, different mechanisms. |
| **Fullscreen** | `electron/fullscreen-state.cjs` state machine + `main.cjs` OS wiring | `MainActivity.kt` immersive-sticky flags + `WebChromeClient` custom view + Back interception | **PARALLEL, different model.** Desktop = OS window fullscreen (user/idle-auto) + window-maximize (media). TV = immersive sticky + hidden system bars + custom-view container. No shared code. |
| **Downloads** | `main.cjs` hidden-download pipeline + `session.on('will-download')` | `MainActivity.kt` `setDownloadListener` → **toast "not supported"** | **PARALLEL, opposite posture.** Desktop saves files; TV explicitly refuses. |
| **Cosmetics / ad-slot hiding** | renderer CSS + `main.cjs` | `core/BrowserLogic.kt` `Cosmetics.script` | **PARALLEL** (same CSS class list, separate generation). |

**Implication:** "it builds on X" and "the desktop test passes" do **not**
imply the TV behaves the same. Each platform's behavior must be established
on its own.

## 3. Per-platform verification matrix (Req D)

### Desktop — macOS & Windows (shared Electron code, differing OS branches)

| Feature | Implemented | Automated-tested | Tested in running app | Physically verified on target |
|---|---|---|---|---|
| **Fullscreen — user (F11/Escape)** | ✅ | ✅ fullscreen-state + wiring | — | macOS: **user declared unsuccessful** → Not verified. Windows: **Not tested** (no device). |
| **Fullscreen — idle auto (10 s)** | ✅ | ✅ fullscreen-state 35/35 + wiring | — | macOS: Not verified (unsuccessful). Windows: **Not tested**. |
| **Fullscreen — media** | ✅ | ✅ wiring (macOS/maximize branch + **new win32 native branch**, `5b628f8`) | — | macOS: Not verified. Windows: **Not tested** (win32 branch now Automated-tested only). |
| **Fullscreen — re-assertion backstop** | ✅ | ✅ wiring | — | Not tested on either OS. |
| **Right-click / context menu** | ✅ (`Menu.setApplicationMenu(null)`; `context-menu` suppressed on `linkURL`) | ✅ wiring | — | macOS: Not verified. Windows: **Not tested**. |
| **Downloads** | ✅ hidden-download pipeline + `will-download` | ✅ popup-blocker + wiring | — | macOS: Not verified. Windows: **Not tested**. |
| **Popups (scripted)** | ✅ | ✅ popup-blocker 53/53 + wiring | — | Not tested on either OS. |
| **Ad redirects (main-frame + subresource)** | ✅ | ✅ protection + ad-signals + wiring | — | Not tested on either OS. |
| **Download-gesture ad-piggyback block** | ✅ | ✅ popup-blocker + wiring | — | Not tested on either OS. |

**Desktop automated suite: 231/231** (`npx tsc --noEmit` clean; `npm run build` OK).
**Desktop physical verification: none confirmed.** The user reported the macOS
rectification unsuccessful and has **not** tested Windows. So desktop is
**Implemented + Automated-tested**, but **Not physically verified** on either
target OS.

### Android TV

| Feature | Implemented | Automated-tested | Tested in running app | Physically verified on target |
|---|---|---|---|---|
| **Fullscreen (media)** | ✅ immersive sticky + custom view + Back + focus re-apply | ❌ cannot run (no JDK/Android SDK in sandbox) | ❌ | ❌ user has not tested TV |
| **Right-click / context menu** | N/A — remote/D-pad has no right-click model | N/A | N/A | N/A |
| **Downloads** | ✅ **explicitly unsupported** — `setDownloadListener` shows toast, never opens ad/download | ❌ | ❌ | ❌ |
| **Popups (scripted)** | ✅ `onCreateWindow` blocks; user-gesture goes through attached-carrier handoff | ❌ (Kotlin unit tests exist for `DomainBlocker`/`PointerMath`/`BrowserLogic` but cannot execute here) | ❌ | ❌ |
| **Ad redirects (main-frame + subresource)** | ✅ `shouldOverrideUrlLoading` + `blockIfNeeded` (403) | ❌ | ❌ | ❌ |
| **Scheme gating (intent:/file:/javascript:)** | ✅ `shouldOverrideUrlLoading` returns true for non-http(s)/about | ❌ | ❌ | ❌ |
| **Address resolution** | ✅ (parallel, simpler than desktop) | ❌ (cannot run `BrowserLogicTest.kt`) | ❌ | ❌ |
| **Remote nav / pointer / scroll** | ✅ `PointerMath.kt` + `MainActivity` wiring | ❌ (`PointerMathTest.kt` exists, cannot run) | ❌ | ❌ |

**Android TV: Implemented for all features (by source audit), but NOT
Automated-tested, NOT Tested-in-running-app, NOT Physically-verified** — the
sandbox has no JDK/Android SDK, and the user has not run the TV app.

## 4. Unavailable physical-device testing (Req E) — explicit

| Platform | Required physical test | Status |
|---|---|---|
| **macOS** | Run the app, confirm idle auto-fullscreen engages at 10 s, right-click on link suppresses native menu, download click opens no ad tab | **Declared unsuccessful by user** — must be re-run and pass before any release. |
| **Windows** | Confirm media-fullscreen uses native fullscreen (taskbar hidden), idle auto-fullscreen engages, right-click/download/popup behavior | **Not tested** — no Windows device in this session. |
| **Android TV** | Confirm fullscreen/media, popup block, ad-redirect block, download toast, remote nav on a real TV/box | **Not tested** — no TV device; no Android SDK to run unit tests. |

## 5. Release decision (Req E)

**Do NOT cut a new release.** Req E requires regression testing on **all three**
platforms before a release. The current state is:

- **Desktop:** automated regression **passes (231/231)**, but **no platform has
  been physically verified** — macOS was reported unsuccessful and Windows has
  not been tested.
- **Android TV:** **no automated regression could be run** (no JDK/Android SDK)
  and **no physical test** performed.

Neither the "all three platforms regression-tested" bar nor the "unavailable
physical-device testing identified" disclosure is satisfied for a release. The
release should wait until (a) macOS is re-verified and passes, (b) Windows is
physically tested, and (c) Android TV is at minimum run on a device (or its unit
tests executed in a JDK/Android-SDK environment).

## 6. Findings requiring action before release

1. **macOS rectification unverified.** The three fixes (idle auto-fullscreen,
   right-click link suppression, download-gesture ad-tab block) are
   Implemented + Automated-tested, but the user's field test was unsuccessful.
   Re-run on macOS and capture the `chromiumcore.log` fullscreen/popup traces
   before trusting the automated tests.
2. **Windows never physically tested.** The win32 media-fullscreen branch now
   has a dedicated automated test (`5b628f8`), but native fullscreen behavior,
   idle auto-entry, and the context-menu/download paths still need a real
   Windows run.
3. **Android TV entirely unverified at runtime.** The source audit is coherent,
   but no execution (unit or device) has confirmed it. Run `PointerMathTest`,
   `DomainBlockerTest`, `BrowserLogicTest` in a JDK/Android-SDK environment and
   smoke-test on a TV/box.
4. **Address-resolution divergence (low risk).** TV `UrlInput.resolve` is a
   simpler parallel of desktop `classifyAddress`. Not a crash, but behavior
   differs on edge inputs (IPv6, numeric-TLD). Decide whether to align or
   document.

## 7. New work in this audit

- **Commit `5b628f8`** — `test(fullscreen): cover the Windows media-fullscreen
  native setFullScreen branch`. Stubs `process.platform = 'win32'` via
  `Object.defineProperty` and asserts the native-fullscreen enter/leave path
  independently of the macOS/maximize path. Pushes the desktop suite to 231/231.

## 8. How to run the desktop regression

```bash
npm ci --ignore-scripts && npm run build
node scripts/prepare-desktop.mjs
cd .desktop-build
node --test electron/popup-blocker.test.cjs electron/ad-signals.test.cjs \
  electron/fullscreen-state.test.cjs electron/protection.test.cjs \
  electron/youtube-shield.test.cjs electron/log.test.cjs \
  electron/main.wiring.test.cjs shared/link-support.test.js shared/address.test.ts
```

Expected: **231 passing, 0 failing.**
