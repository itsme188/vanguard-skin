# Analysis Diagnostics, Phases B and C: factor summary and layout

Date: 2026-12-11. Follows Phase A (`2026-12-11-diagnostics-phase-a.md`, commit
871fcfd0). Owner's complaint: "too much is uncategorized" (Phase A) and "I don't
see factors like AI" (this plan).

Committed file, public repo: no portfolio figure or position detail appears
here. Measurements behind the rulings were taken read-only on the live
database and stay in the session and in gitignored `docs/private/`. Browser
evidence (screenshots, figures) from C2 goes to the coordination sandbox
folder or `docs/private/`, never to a committed file.

## What is wrong today

1. **The factors are hidden.** The nine thematic factors (AI, Tariff, Rate
   Sensitivity and the rest) appear only after the owner clicks "Factor
   Exposure" and then a factor pill. The page opens on Classification ·
   Category, so a first look never shows a factor.
2. **No one-line answer per factor.** Each factor has a Breakdown table, one
   at a time. Nothing says "how much of my book is highly exposed to AI" next
   to the same answer for the other factors.
3. **Direction is visible in one place only.** The Breakdown's "Net exp %"
   column counts an option at delta (a put lowers its row). The heatmap weighs
   every row by market value, so it cannot show that a put offsets its name.
   Synthetic example: long $100 of a Very High AI stock and a put on the same
   stock with delta −0.6 on $100 of underlying: by value the row is $100 + the
   put's premium, both "Very High AI"; by net exposure it is $40.
4. **Layout.** Two market-wide read-outs (Significant Moves, Momentum pulse)
   sit at the top, above the owner's own allocation. The default
   Classification dimension is Category, the least useful view for a book of
   mostly single stocks; Sector is what the owner reads.

## Rulings

Owner-delegated, reversible (feedback memory 2026-10-26). Revised after the
Codex review (record at the end).

- **B-R1 Measure.** A factor tile's headline is the **net delta-adjusted
  exposure, as % of the scope's net worth, in holdings at the factor's top
  tier**. Same base, same per-row exposure (`resolveBookRowExposure`), same
  option deltas and leveraged-fund rules as the Factor Exposure Breakdown's
  "Net exp %" column. The tile equals the sum of the Breakdown's top-tier rows
  (tested to 1e-9 percentage points; the screen may differ by display
  rounding, ±0.1 point). The claim of agreement is strip versus Breakdown
  only: the heatmap and the macro-theme score weigh by market value and say
  so (B-R5).
- **B-R2 Top tier, per factor (one constant, `FACTOR_TOP_TIER_LEVELS` in
  `lib/factors.ts`).** High, Very High, plus the two non-standard top levels
  the data carries: `International` (Int'l Exposure; ranked with High in
  `FACTOR_SORT_RANK`) and legacy `Yes` (Crypto). Crypto's classifier writes
  No / Moderate / Very High, so its top tier is Very High (and Yes). A test
  walks every level the classifier and the factor CSV can write and asserts
  each is either in the top tier or explicitly below it.
- **B-R3 Growth vs Value is not on the strip.** It has no "top tier", and the
  heatmap already overrides a stored Growth or Value with the classification
  style Blend, which the Breakdown does not; a tile would have to pick one of
  two existing readings. The Size and Style tilts (made consistent in Phase A)
  already answer growth versus value. The strip shows eight factors.
- **B-R4 Split, worded as what it measures.** Under the headline: "long X% ·
  offset −Y% by puts and shorts on these names". Long is the sum of positive
  row exposures in the top tier, offset the sum of negative ones; per row, so
  a put is an offset even when the same name is also held long. Omitted when
  zero. The strip note says an index option counts under the index's own
  rating (an S&P 500 put rated Moderate AI does not offset High AI names), and
  that this is exposure, not a measure of protection in a sell-off (that is
  Defense and Scenarios).
- **B-R5 Scope of change.** Phase B adds the strip and a direction marker on
  the heatmap. It does NOT change `computeMacroFactorTilts`, the macro-theme
  card, the security page's factor share, or any narrative prompt; heatmap
  weights stay market value. Aligning those moves a published ranking and is a
  separate decision (Follow-ups). The strip's note names the difference.
- **B-R6 Not rated, non-cancelling.** "Not rated: Z% of gross exposure" shows
  when the factor's Unknown bucket holds 5% of gross exposure or more, where
  both sides are sums of absolute row exposure (longs and shorts cannot
  cancel). Not applicable (Phase A, fixed income and cash) is neither rated
  nor a gap and is not shown.
- **B-R7 Estimated inputs are disclosed, not refused.** The strip reads the
  same exposure path as the Breakdown and the Net exposure badge, which uses
  the documented volatility chain (option-implied, then IBKR underlying IV,
  then a 30% default) and, only when the underlying has no price, the scenario
  engine's market-value fallback. Refusing those rows on the strip alone would
  make the strip disagree with the Breakdown. Instead the strip shows "N
  options use an estimated volatility" and "N options have no underlying
  price" when non-zero, from an additive provenance field on the option
  exposure map. Changing the badge's policy is out of scope.
- **B-R8 Unknown is not zero.** Rows whose exposure is null (a leveraged or
  inverse fund with no usable factor) are left out of every sum, as the
  Breakdown does, and the strip says "N positions not counted (leverage
  factor unknown)". The heatmap's direction field is `"long" | "offset" |
  null`; null shows "exposure not modelled" in the cell's title, never a
  neutral chip.
- **B-R9 Heatmap direction.** A heatmap row whose summed net exposure is
  negative carries an "offset" chip beside its weight. Levels, colours, weights
  and sort order are unchanged.
- **C-R1 Default views.** Classification opens on **Sector**; Factor Exposure
  opens on **AI Exposure**. An explicit `?dimension=` is honoured as before.
- **C-R2 Order.** Header → view toggle → TrustStrip → **Factor summary
  strip** → Allocation (Classification / Factor Exposure toggle, donut,
  Breakdown) → Concentration and Classification card → Quantitative Factor
  Analysis → Scenario Modeling → Options Greeks → Fixed Income → Risk
  Decomposition → Position-Level Risk → **Market read-outs** (Significant
  Moves, Momentum pulse, under that heading) → Income. Nothing is removed. The
  strip shows in both modes.
- **C-R3 Strip interaction.** A tile is a link to Factor Exposure with that
  factor's Breakdown (same URL `navigate` builds). Keyboard and touch work; no
  hover-only affordance.
- **C-R4 Mobile.** Below 768px the strip is a two-column grid; no horizontal
  scroll.
- **Known limit, unchanged:** a named scope that matches no account resolves
  to every account (`resolveScope`, OPEN owner question in CLAUDE.md). The
  strip takes the `accountIds` the page already resolved, so it always matches
  the Breakdown beside it; it does not fix that question.

## Units

One owner per file. Server rendering is chosen: no new route.

### B1. Server reader (Opus)

Files: `lib/queries/analysis.ts` (new export `getFactorExposureSummary`),
`lib/compute/exposure.ts` (additive provenance on the option exposure map),
`lib/factors.ts` (`FACTOR_TOP_TIER_LEVELS`, `STRIP_FACTORS` = the nine minus
growth_vs_value). Tests: `tests/queries/factor-exposure-summary.test.ts`,
`tests/factors/factor-top-tier.test.ts`.

- One query, the same universe, scope rule, unmatured and live-option
  filters and joins as `getAllocationByDimension`'s factor branch, selecting
  `factorBucketSql(f)` for every strip factor in one pass;
  `resolveBookRowExposure` once per row; base from `breakdownExposureBase`.
- Returns `{ base: number | null, factors: [{ factor, topLongPct,
  topOffsetPct, topNetPct, notRatedGrossPct, levels: [{ level, netPct }] }],
  unmodelledCount, estimatedVolOptions, unpricedUnderlyingOptions }`. Every pct
  is null when the base is unusable (the Breakdown's own rule).
- Provenance: `OptionExposureMap` entries gain `ivSource` and
  `usedPriceFallback` (additive; no existing reader changes behaviour).

Tests (migrated in-memory DB, synthetic figures):

1. Parity: every strip factor and level, `netPct` equals
   `getAllocationByDimension(db, factor, ids)` `exposure_pct` (1e-9), on a
   fixture with a long stock, a long put on it, an index put, a short stock in
   a second account, a bond, a cash fund, a 2x leveraged fund, an inverse fund
   with no tracked index, and an unrated stock.
2. Hand-worked arithmetic (independent of the engine) for the parts with no
   option model: short stock lands in offset with −its value; the 2x fund at
   twice its value; a non-USD stock at its FX rate; net = long + offset.
3. Top tier: International and Yes count; Moderate does not; a bond is Not
   applicable on AI and in no sum.
4. Not rated: a long and a short unrated name of equal size give a gross
   share above the threshold while their net is zero.
5. Base: zero, negative, near-neutral and missing net worth each give null
   pcts; `[]` scope gives no rows; `undefined` reads every account.
6. Unmodelled: the inverse fund with no factor is counted, in no sum.
7. Provenance: an option with no implied or IBKR volatility counts once in
   `estimatedVolOptions`; `getPortfolioExposureSummary` output is unchanged
   (pinned).

### B2. Strip component and view helper (Sonnet)

Files: `lib/analysis/factor-tile-view.ts` (pure, import-free of server code),
`app/dashboard/components/analysis/FactorSummaryStrip.tsx` (client). Tests:
`tests/analysis/factor-tile-view.test.ts`,
`tests/dashboard/factor-summary-strip-source.test.ts`.

- `factorTileView(row)` returns the headline, the long/offset line (omitted at
  zero), the Not rated line (B-R6), and null-base wording.
- Every number through `<Pct>` / `<Count>`; colours from the existing tone
  tables; no hand-written colour pairs.
- Strip note: "Net exposure as % of net worth, options at delta: the same
  measure as the Factor Exposure breakdown. The heatmap below weighs by market
  value. An index option counts under the index's own rating. Exposure, not
  protection in a sell-off." Plus the B-R7 and B-R8 count lines when non-zero.

### B3. Heatmap direction (Opus for the reader, Sonnet for the component)

Files: `lib/queries/analysis.ts` (`getFactorHeatmap` gains `direction`),
`app/dashboard/components/FactorHeatmap.tsx`. Runs after B1 (same server
file, same owner).

- Resolve exposure per holding (account and security, with the leverage
  identity columns) BEFORE the heatmap's per-symbol grouping, then sum by the
  heatmap's key; weights and order unchanged.
- Tests: a put row is "offset", its stock "long", an unmodelled fund null; a
  name held long in one account and short in another sums first;
  `computeMacroFactorTilts` output byte-identical before and after (pinned,
  proves B-R5).

### C1. Page wiring, defaults and order (Sonnet)

Files: `app/dashboard/analysis/page.tsx` (sole owner of page wiring: calls
`getFactorExposureSummary` with the page's `accountIds` and renders the
strip), `app/dashboard/components/AnalysisView.tsx` (toggle targets). Tests:
the existing default-dimension tests updated; a source-pin on section order
with `anchorIndex`.

Depends on B1's type and B2's component; can be written against the B1
signature in parallel and wired once both land.

### C2. Browser check (controller)

Sandbox (`npm run sandbox -- up --task diagnostics-phase-bc`), Vanguard and
All, desktop and 375px:

- Opens on Sector; strip above the fold on desktop.
- AI tile equals the sum of the AI Breakdown's top-tier "Net exp %" cells
  (±0.1 point); long + offset = headline.
- A tile click and a keyboard Enter both open that factor's Breakdown; a
  bookmarked `?dimension=fund_category` still opens Category.
- An option row on the heatmap shows its direction chip.
- Privacy toggle masks every strip number.
- Market read-outs at the bottom still load; mobile two-column, no scroll.

## Order and parallelism

B1 → B3 server (one owner). B2 and C1 in parallel with B1 against its
signature. C2 last.

## Checks

`npm run verify:changed`, `npx tsc --noEmit -p .`, full suite, `next build`
(a server page renders a new client component), C2, privacy scan of the diff.

## Follow-ups (not in this plan)

1. Align `computeMacroFactorTilts` (macro-theme card, security page factor
   share, narratives) to signed delta exposure. Moves a published ranking.
2. One Growth / Value / Blend reading across heatmap, Breakdown and drill-down
   (heatmap's style override versus stored factor).
3. Security page Factor Profile and the heatmap narrative still show stored
   equity levels for a bond or cash fund (Phase A was Diagnostics only).
4. From Phase A: static bond category, tilt value basis, unpriced-option ETF
   drill-down mismatch.

## Review record

Codex round 1 (read-only, 2026-12-11): REVISE, 14 findings.

| # | Sev | Finding | Disposition |
|---|-----|---------|-------------|
| 1 | High | Exposure path uses a default volatility and a price fallback | Accepted as disclosure (B-R7); refusal on the strip alone would break parity with the Breakdown and badge |
| 2 | High | Crypto and Int'l levels not covered by High/Very High | Accepted (B-R2, walk-every-level test) |
| 3 | Med | Growth/Value has Blend and a heatmap override | Accepted: Growth vs Value dropped from the strip (B-R3), follow-up 2 |
| 4 | High | Net exposure cancels for coverage | Accepted (B-R6, gross) |
| 5 | High | Unknown exposure shown as zero | Accepted (B-R8) |
| 6 | High | Heatmap groups by symbol before exposure | Accepted (B3 resolves per holding first) |
| 7 | High | Named empty scope becomes all accounts | Noted as known limit; strip uses the page's resolved ids, so it matches the Breakdown |
| 8 | Med | Base refusal cases untested | Accepted (B1 test 5); structured reasons reuse the Breakdown's rule |
| 9 | Med | "Hedges" overstates | Accepted (B-R4 wording) |
| 10 | Med | "One measure across the page" too broad | Accepted (B-R1, B-R5 note) |
| 11 | Med | Plan carried live-book observations | Accepted: synthetic example; evidence stays private |
| 12 | High | Parity alone can reproduce an error | Accepted (B1 test 2 hand-worked; C2 privacy, keyboard, bookmark) |
| 13 | Med | `page.tsx` had two owners; route undecided | Accepted: server render, C1 sole owner |
| 14 | Low | Calculation versus display precision | Accepted (1e-9 in tests, ±0.1 point on screen) |
