## Summary

Three field-reported defects fixed on top of v1.0.28.

### 1. Double-click still dead (Windows + Mac)
The mouse fallback stood down whenever `linkIdentifier` was set, but the in-page route's console channel can be dead (context-id mismatch after re-attach, renderer restart, DevTools held) while `linkIdentifier` is STILL set — leaving BOTH routes dead. The fallback is now ALWAYS armed; the `serveLinkDialog` cooldown dedupes any overlap with the in-page route.

### 2. Double-click identity breaks on re-render
The in-page script compared anchors by strict element identity (`anchor ===`). When the page re-renders the DOM between clicks (SPA router, ad refresh), the second click lands on a different node with the same href and the match fails. Replaced with a stable key (href + click position) so a re-rendered node with the same destination still counts as a double-click.

### 3. TV consent-box clicks dropped
Synthetic `SOURCE_TOUCHSCREEN` down/up reaches same-origin content but is dropped by cross-origin iframe widgets (YouTube/Google consent boxes). Added a JS-level click fallback via `elementFromPoint` + `el.click()` that reaches the iframe handlers.

### 4. Refocus reload backup
`did-finish-load` now also sets the `lastRequested` baseline, covering SPA navigations and redirect chains where `did-commit-navigation` was missed.

**Tests:** Full suite 196/196, wiring 67/67.
