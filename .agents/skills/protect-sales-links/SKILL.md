---
name: protect-sales-links
description: >-
  Mandatory safety checklist and verification workflow whenever any task touches or nears CTV sales links,
  shortened links (is.gd / shorten.asia / tinyurl), /l/:ref or /xem/:viewCode routes, ctvShortLinks cache,
  ctvLinkConfig, AccessTrade tracking parameters (sub2, sub4, utm_*), or server.js / index.html CTV logic.
---

# Protect CTV Sales Links & Revenue Attribution Skill

Use this skill BEFORE modifying any code in `server.js`, `index.html`, or `ctv-view.html` that could affect CTV link generation, URL shortening, redirects, or AccessTrade tracking parameters.

## 1. Immutable Assets (DO NOT ALTER FORMAT OR KEYS)

1. **Bridge & Dashboard URLs:**
   - Sales bridge routes: `/l/<ref>` (VietCredit default) and `/l/<ref>/<projectKey>` (e.g. `/l/<ref>/tnex`).
   - CTV dashboard routes: `/xem/<viewCode>` and `/x/<viewCode>`.
   - `viewBase` in `ctvLinkConfig` must never be silently rewritten or wiped.
2. **Short-Link Cache (`ctvShortLinks`):**
   - Keys produced by `buildShortLinkCacheKey(mode, fullSalesLink)` (e.g. `short_auto|https://<domain>/l/<ref>`, `short_auto|https://<domain>/l/<ref>/tnex`, `dashboard|https://<domain>/xem/<viewCode>`).
   - Immutability enforced by `mergeShortLinksImmutable` (`server.js`) and `mergeClientShortLinksImmutable` (`index.html`).
   - **Rule:** Only generate a short URL when a cache entry does **not** exist yet (`!cachedEntry`). NEVER trigger `force_refresh: true` automatically or change cache key strings for existing entries.
3. **Outbound AccessTrade Tracking Parameters:**
   - Inside `/l/:ref` (`server.js`), outbound `go.isclix.com` redirect MUST always preserve:
     - Primary CTV field (`ctvField`, default `sub2=<ref>`)
     - Existing campaign params (including `sub4=oneatweb`)
     - Parallel UTMs via `appendParallelUtmToRedirectUrl`: `utm_source=<ref>`, `utm_campaign=<ref>`, `utm_content=<projectKey>`.
4. **CTV Attribution & Tracking Extraction:**
   - `pickAtTrackingField`, `resolveLeadRefWithFallbackServer`, `mapAccessTradeItemToConversionRow` (`server.js`), and `getLeadCtvCode` (`index.html`).

## 2. Pre-Edit Guardrail

Before editing `server.js` or `index.html`:
1. Confirm the requested change does **not** alter `buildCtvSalesLink`, `buildCtvTrackedBridgeLink`, `getOutboundTrackingBaseLink`, `buildShortLinkCacheKey`, `findSalesLinkForCtv`, `/l/:ref` path parsing, or `view_code` generation.
2. If adding a new Affiliate project (e.g. VPBank), isolate it under `projects.<projectKey>` (`campaignHistory` + `/l/<ref>/<projectKey>`) without modifying `vietcredit` or `tnex` keys or fallback defaults.
3. If the user explicitly asks to alter sales links or shortener behavior, stop and present an impact analysis first (do not edit code without explicit approval).

## 3. Mandatory Verification Checklist After Any Edit

Run these commands cleanly and confirm **100% pass**:

1. Full verification suite (sequential):
   ```powershell
   node --test --test-concurrency=1 tests/verify-order-detail-sync.mjs tests/verify-conversions-sync.mjs tests/verify-ctv-view.mjs tests/verify-multi-project.mjs tests/verify-snapshot-cache.mjs tests/verify.mjs
   ```
2. Production bundle check:
   ```powershell
   npm run build
   ```
3. Verify specifically that:
   - `verify-multi-project.mjs` passes VietCredit/TNEX isolation and `/l/:ref` redirect checks.
   - `verify.mjs` passes immutable `ctvShortLinks` cache reuse and bot vs Zalo WebView click counting.
   - `verify-order-detail-sync.mjs` passes `/l/:ref` `sub2` + `utm_source` + `utm_campaign` + `utm_content` preservation and deep `_extra` tracking extraction.
