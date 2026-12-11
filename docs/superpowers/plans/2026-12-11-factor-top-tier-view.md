# Factor top-tier view (AI first) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On Analysis · Diagnostics, every factor's tile and its click-through page answer one question: how much exposure do I carry in this factor's top tier (High and Very High), net and gross, and which names make it up, long and hedge.

**Architecture:** `getFactorExposureSummary` (`lib/queries/analysis.ts`) already walks every book row with its top-tier test. It gains name netting inside the top tier (the 2026-11-24 rule, `nameNettedExposure` / `exposureNameKey`), a gross figure, a per-name list with legs, a fund/single group, per-leg estimate flags and a per-tier count of positions it could not compute. A pure view helper (`lib/analysis/factor-tile-view.ts`) shapes it. The strip tile shows Net and Gross as equal headline numbers. A new `FactorTopTierPanel` replaces the donut and the whole-book badge on every top-tier factor page; the old all-levels Breakdown table stays below, closed by default.

**Tech Stack:** Next.js 16 App Router, React 19, TypeScript 5, better-sqlite3, Vitest (migrated in-memory DB fixtures; UI by source-pin tests plus a browser check, as the repo has no DOM test harness).

**Spec:** this document. Owner request 2026-12-11 (session transcript): "When I think about my AI exposure, I'm thinking about high and very high … The net and gross numbers should jump out more … the point is for me to see my risk and exposures really easily." Owner approved: ETF hedges counted in full for now, on their own clearly labelled line. The owner-data measurements that motivated this plan are in gitignored `docs/private/2026-12-11-factor-top-tier-measurements.md`; no figure from them goes into a committed file or fixture.

**Review record:** Codex read-only review 2026-12-11, one round (small plan): REVISE, 13 findings, all folded (see "Codex findings and how they were folded" at the end).

## Rulings

- **T-R1 Top tier only.** On the tile and on a factor page, the counted figures are the factor's top tier: `isFactorTopTier` (`lib/factors.ts`, `FACTOR_TOP_TIER_LEVELS`). Growth vs Value has no top tier and keeps today's page unchanged (donut, Breakdown, badge).
- **T-R2 Net by name inside the tier.** Within one factor's top tier, rows are netted by name first (`exposureNameKey`, `nameNettedExposure`, `lib/compute/exposure.ts`; owner ruling 2026-11-24). Net is unchanged by this. Long = Σ positive names, Hedges = Σ negative names (≤ 0), Gross = Long − Hedges, all over net worth. A put on a name the owner holds long shrinks that name's line; it is shown as a leg. This CHANGES the tile's long and offset figures from per-row to per-name (both shrink by the same amount; net is identical).
- **T-R3 A row's tier is its own bucket (Breakdown parity).** A row is in the top tier when `factorBucketSql` puts it there: an option's own `security_factors` row first, else its underlying's. Netting happens only among a name's rows that are in the tier. An option rated differently from its underlying therefore stays outside its stock's tier line; that is a data question, not a view rule (it is rare: counted in the private notes). Tested both ways in Task 1.
- **T-R4 Two groups.** A name is in group `"fund"` (title "Funds (ETFs and mutual funds)") when the name's own security type, the underlying's for an option (`underlying_security_type`), else `security_type`, is `ETF` or `Mutual Fund`, case-insensitively. Every other name, an option whose underlying has no `securities` row included, is `"single"` (title "Single securities"). Both lists are split into these groups, each with a subtotal.
- **T-R5 Funds count in full, and the page says so.** Exact sentence, one exported constant `FUND_IN_FULL_CAPTION` in `lib/analysis/factor-tile-view.ts`, read by both the strip note and the panel: "A fund counts in full under its own rating: a put on a sector fund counts as a full hedge here, and the names inside a broad fund rated lower count as none. Look-through by fund holdings is not built yet."
- **T-R6 Words.** Headline labels "Net" and "Gross". List titles "Long" and "Hedges & shorts". The tile's split line reads "long X · hedges Y". Hedge definition, exact sentence, constant `HEDGE_DEFINITION`: "Hedges & shorts are names whose exposure is negative after netting each name: for example long puts, short shares, short calls or an inverse fund." Tier wording comes from `tierCaption(levels)`: the top-tier levels present, highest first by `FACTOR_SORT_RANK`, joined by " and ", prefixed "rated " (e.g. "rated Very High and High", "rated International"); with none present, "rated in the top tier". Panel title: "{Factor label}: {levels or 'top tier'}". The heatmap's "offset" chip is unchanged (out of scope).
- **T-R7 Page layout by capability.** For a factor in `STRIP_FACTORS`, the page always uses the new layout: `FactorTopTierPanel` in place of the donut card, no whole-book "Net exposure · gross" badge, and the Breakdown table inside a `<details>` element closed by default, summary text "All levels, including those not counted above", full width under the panel; row click-to-drill keeps working inside it. When the summary failed to load, the panel shows `<EmptySection>` "Top-tier exposure could not be loaded." and the old view is NOT restored. Classification and Growth vs Value keep today's layout and badge.
- **T-R8 Legs and identity.** A name shows its legs when it has two or more securities OR any option leg (so an option-only position always shows which contract it is). Leg labels: an option by `formatCompactOptionSymbol(symbol)` (`lib/format.ts`); a `Bond` by "bond"; anything else "shares". The same security in several accounts is ONE leg (summed). Display symbol: the underlying's symbol for an option with a resolved underlying (link to the underlying's security id); for an option with no underlying row, the compact option symbol, linking to the option's own id.
- **T-R9 Estimates are marked on the leg.** A leg whose exposure used the default volatility (`usedDefaultVolatility`) or the no-underlying-price fallback (`usedPriceFallback`) carries `estimate: "default-volatility" | "no-underlying-price"`; the panel shows "est." after its figure with a `title` naming the reason ("delta from an assumed volatility" / "no underlying price: valued by market value"), and the name line shows "includes an estimate". These are the existing engine rules the strip already counts; nothing new is guessed.
- **T-R10 Uncomputed positions are visible.** Rows in the tier whose exposure is null (leveraged or inverse fund with no known factor) are counted per factor as `topUnmodelledCount`. The panel prints "{n} positions rated in this tier could not be measured and are left out" (`<Count>`); with no computed name and n > 0 the state is `"unmeasured"`, never "empty".
- **T-R11 Exact zero only.** A name whose summed exposure is exactly 0 in dollars (|x| < 0.005 USD) is in neither list and is counted: "{n} names net to zero" (`<Count>`). Every other name is listed, however small, so the lists add up to the headline figures.
- **T-R12 Order.** Long names by net % descending; hedges by net % ascending; ties by display symbol A→Z. "Single securities" group first, then "Funds (ETFs and mutual funds)".
- **T-R13 Base and its words.** Every % is of net worth (`breakdownExposureBase`). When it is unusable (missing, zero, negative, or 5% of gross exposure or less) every pct is null; tile and panel both print `BASE_UNUSABLE_TEXT`: "Exposure shares are not shown: net worth is missing, zero, negative, or too small next to gross exposure." The tile's Not rated line becomes "Not rated: Z% of this scope's gross exposure" (its own base, stated). The panel also carries the existing sentence "This is exposure at today's delta, not protection in a sell-off."
- **T-R14 Empty tier.** A usable base, no top-tier rows at all: `<EmptySection>` "No positions {tierCaption} in this scope."

## Global Constraints

- Every portfolio number renders through `lib/privacy/components.tsx` (`<Pct>`, `<Count>`); no `toFixed(` or `toLocaleString(` in a component.
- No client file and no file under `lib/analysis/` value-imports `lib/compute/*`, `lib/queries/*`, `lib/db*` or `lib/tws/*`. `lib/analysis/factor-summary-types.ts` stays import-free. `formatCompactOptionSymbol` is applied on the SERVER in Task 1 (leg `label` arrives as text), so no client file imports it.
- `nameNettedExposure` / `exposureNameKey` are the one netting copy.
- Symbols link with `SymbolLink` (`app/dashboard/components/SymbolLink.tsx`).
- Hedge figures render through `<Pct className="text-down">` as the strip already does; no hand-written tint pairs.
- No-data states render `<EmptySection>` (`app/dashboard/components/EmptySection.tsx`).
- `getPortfolioExposureSummary` output must not change (existing pinned test). The parity test "every strip factor and level equals getAllocationByDimension's exposure_pct" must keep passing.
- Committed docs and tests carry no owner figures or holdings: fixtures use invented tickers (e.g. `AAA`, `FND`) and round invented amounts.
- Commands run with `PATH=/opt/homebrew/opt/node@24/bin:/usr/sbin:$PATH`.

## Review Focus

1. **One name long in one account and hedged in another** (shares in account A, a put in account B, scope every account): one line, net of both, two legs. Task 1.
2. **An option whose underlying has no `securities` row:** own line under its compact option symbol, group `"single"`, linking to its own id, inside the totals. Task 1.
3. **A fund stored with type `Stock`** (IBKR's weak label before enrich promotes it): grouped `"single"`, because grouping reads the stored type only. Pinned as a known limit in Task 1.
4. **Privacy toggle on:** every figure on the tile and the panel, subtotals, legs and counts included, masked. Source pins in Tasks 3 and 4 plus the Task 5 browser check.
5. **Net worth unusable, a tier with no rows, a tier with only unmeasurable rows:** the T-R13 / T-R14 / T-R10 texts, no "NaN", no list of "0.0%". Tests in Task 2.

---

### Task 1: Name-netted top tier with names, legs and flags in the summary reader

**Files:**
- Modify: `lib/analysis/factor-summary-types.ts`
- Modify: `lib/queries/analysis.ts` (`getFactorExposureSummary`, ~line 795; its bucket columns)
- Test: `tests/queries/factor-exposure-summary.test.ts` (extend; reuse its fixture builder)

**Interfaces:**
- Produces (in `factor-summary-types.ts`, import-free):

```ts
export type FactorNameGroup = "single" | "fund";
export type FactorLegEstimate = "default-volatility" | "no-underlying-price";
export interface FactorTopTierLeg {
  securityId: number;
  /** Server-formatted: compact option symbol, "bond" or "shares" (T-R8). */
  label: string;
  netPct: number | null;
  estimate: FactorLegEstimate | null;
}
export interface FactorTopTierName {
  /** Link target (T-R8): exposureNameKey, i.e. the underlying's id for an option with a resolved underlying. */
  securityId: number;
  /** Display symbol (T-R8). */
  symbol: string;
  group: FactorNameGroup;
  netPct: number | null;
  /** Empty unless the name has 2+ securities or any option leg (T-R8). */
  legs: FactorTopTierLeg[];
}
// FactorExposureSummaryRow gains:
//   topGrossPct: number | null;     // Long − Hedges, name-netted (T-R2)
//   topTierLevels: string[];        // top-tier levels present, FACTOR_SORT_RANK high→low
//   topNames: FactorTopTierName[];  // every top-tier name with non-zero net (T-R11), unsorted
//   topNetZeroCount: number;        // T-R11
//   topUnmodelledCount: number;     // T-R10: distinct securities in the tier with null exposure
// topLongPct / topOffsetPct keep their names; doc comments change to "name-netted (T-R2)".
```

- [ ] **Step 1: Write the failing tests** (in the existing describe; invented tickers and round amounts; every expected figure worked by hand in the test comment, never by a second engine run):
  - `"nets a held name's put into its long line (T-R2)"`: stock long and its own put, both top tier → `topOffsetPct` 0, `topNetPct` unchanged, `topGrossPct` = long net; two legs, the option labelled `formatCompactOptionSymbol(occ)`, the stock `"shares"`.
  - `"a short call shrinks the long; a short put adds to it"`: signed exposures from the fixture's delta inputs.
  - `"an overhedged name is a hedge line with both legs"`: net < 0 → in the hedges side of `topOffsetPct`, legs listed.
  - `"an inverse fund is a fund-group hedge"`: fund with leverage factor −1 → `group: "fund"`, negative `netPct`.
  - `"ETF and Mutual Fund are fund; Stock is single (T-R4)"` and `"a fund stored as Stock groups as single (known limit, Review Focus 3)"`.
  - `"one name across two accounts is one line (Review Focus 1)"`: shares in A + put in B → one name, two legs; shares in A + shares in B → one name, `legs` `[]`.
  - `"the same option long in one account and short in another nets to zero and is counted"`: `topNames` excludes it, `topNetZeroCount` 1.
  - `"an option-only name shows its contract"`: a lone put → one leg with the compact symbol.
  - `"an option with no underlying securities row keeps its own line (Review Focus 2)"`: `symbol` = compact option symbol, `securityId` = the option's id, `group: "single"`, counted in `topLongPct` / `topOffsetPct`.
  - `"an option rated outside its stock's tier is not netted into it (T-R3)"`: stock High AI, its put with its own row rated Moderate → the stock's name has no put leg and the put is in no top-tier figure; and the reverse (stock Moderate, option rated High) → the option is its own top-tier name. The parity test still passes.
  - `"legs carry their estimate flag (T-R9)"`: an option with no IV source → `estimate: "default-volatility"`; an option with no underlying price → `"no-underlying-price"`; a stock → `null`.
  - `"an unmeasurable fund in the tier is counted, not listed (T-R10)"`: inverse fund with no factor → `topUnmodelledCount` 1, not in `topNames`.
  - `"topTierLevels lists present top-tier levels, highest first"`: `["Very High", "High"]`; Int'l → `["International"]`.
  - `"unusable base: gross, names and legs carry null pcts"`: extend the existing missing / zero / negative / near-neutral cases to assert `topGrossPct`, every `netPct` null while names and counts are still present.
  - Update the existing `"the put on the held name is an offset in its own top tier…"` test to the T-R2 outcome.

- [ ] **Step 2: Run to verify they fail**
  Run: `PATH=/opt/homebrew/opt/node@24/bin:/usr/sbin:$PATH npx vitest run tests/queries/factor-exposure-summary.test.ts`
  Expected: the new tests FAIL (missing fields); existing tests pass except the one being updated.

- [ ] **Step 3: Implement in `getFactorExposureSummary`.**
  Add to the bucket columns `s.symbol AS symbol, s.underlying_symbol AS raw_underlying_symbol, s_lev.symbol AS underlying_symbol_resolved` (`s_lev` is `LEVERAGE_UNDERLYING_ALIAS`, already joined by `bookHoldingRowsSql`; `underlying_security_type` already comes from `leverageIdentityColumnsSql`). Per factor, for each row in the tier: null exposure → add `security_id` to that factor's unmodelled set; otherwise push `{ name: exposureNameKey(row), exposure }` for `nameNettedExposure`, and add the exposure to that name's leg keyed by `security_id` (summed across accounts) with its estimate flag from `optionExposures`. Name display, link target and group per T-R4 / T-R8. Convert with the existing `exposurePct(…, base)`. Leave `levels` and `notRatedGrossPct` as they are.

- [ ] **Step 4: Run to verify they pass**
  Run: the same command, plus `npx vitest run tests/queries/factor-heatmap-direction.test.ts tests/queries/analysis.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit** `lib/analysis/factor-summary-types.ts lib/queries/analysis.ts tests/queries/factor-exposure-summary.test.ts` ("Factor summary: name-netted top tier with names and legs"), message via `git commit -F <file>`.

### Task 2: View helpers for the tile and the panel

**Files:**
- Modify: `lib/analysis/factor-tile-view.ts`
- Test: `tests/analysis/factor-tile-view.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces:

```ts
export const FUND_IN_FULL_CAPTION: string;   // T-R5 exact text
export const HEDGE_DEFINITION: string;       // T-R6 exact text
export const BASE_UNUSABLE_TEXT: string;     // T-R13 exact text
export const NOT_PROTECTION_TEXT = "This is exposure at today's delta, not protection in a sell-off.";
export function tierCaption(levels: string[]): string;   // T-R6
// FactorTileView changes: headlineCaption = tierCaption(row.topTierLevels);
//   gains grossPct: number | null; fundHedgePct: number | null (Σ negative fund names, null when none);
//   split becomes { longPct: number; hedgePct: number } | null (offsetPct renamed).
export interface TopTierListGroup {
  group: FactorNameGroup;
  title: "Single securities" | "Funds (ETFs and mutual funds)";
  subtotalPct: number | null;
  names: FactorTopTierName[];
}
export interface FactorTopTierPanelView {
  title: string;                                           // T-R6
  state: "ok" | "base-unusable" | "empty" | "unmeasured";
  stateText: string | null;                                // exact text for every non-ok state
  netPct: number | null; grossPct: number | null; longPct: number | null; hedgePct: number | null;
  long: TopTierListGroup[];                                // groups with ≥1 name, T-R12 order
  hedges: TopTierListGroup[];
  netZeroCount: number;
  unmodelledCount: number;
}
export function factorTopTierPanelView(
  row: FactorExposureSummaryRow,
  opts: { label: string; baseUsable: boolean },
): FactorTopTierPanelView;
```

  `state` precedence: `base-unusable` (lists still built so names are visible, figures masked to null), then `empty` (no names, no unmodelled), then `unmeasured` (no names, unmodelled > 0), else `ok`. In `base-unusable` the panel shows the text and the names without figures.

- [ ] **Step 1: Write the failing tests**
  - `"tile carries gross and the fund hedge share"`: invented row long 20, hedges −10 of which fund −6 → `grossPct` 30, `fundHedgePct` −6, `split` `{ longPct: 20, hedgePct: -10 }`.
  - `"tierCaption: present levels highest first; fallback"`: `["High","Very High"]` → `"rated Very High and High"`; `["International"]` → `"rated International"`; `[]` → `"rated in the top tier"`.
  - `"panel orders long desc, hedges asc, ties by symbol, single first (T-R12)"`.
  - `"group subtotals add up to long and hedges"`.
  - `"title"`: `"AI Exposure: Very High and High"`; empty levels → `"Crypto: top tier"`.
  - `"base unusable: state and BASE_UNUSABLE_TEXT; names kept, figures null (Review Focus 5)"`.
  - `"empty tier: 'No positions rated in the top tier in this scope.' (Review Focus 5)"`.
  - `"only unmeasurable rows: state unmeasured, never empty (T-R10)"`.
  - `"the four exported sentences are verbatim"` (FUND_IN_FULL_CAPTION, HEDGE_DEFINITION, BASE_UNUSABLE_TEXT, NOT_PROTECTION_TEXT).
  - Update existing tests for the `offsetPct` → `hedgePct` rename and the new caption.

- [ ] **Step 2: Run to verify they fail**
  Run: `PATH=/opt/homebrew/opt/node@24/bin:/usr/sbin:$PATH npx vitest run tests/analysis/factor-tile-view.test.ts` — Expected: FAIL.

- [ ] **Step 3: Implement** in `lib/analysis/factor-tile-view.ts` (type-only imports, plus `FACTOR_SORT_RANK` from `lib/factors.ts`, which is import-safe for the client).

- [ ] **Step 4: Run to verify they pass** — same command, Expected: PASS.

- [ ] **Step 5: Commit** both files ("Factor views: tile gross and top-tier panel view").

### Task 3: Tile shows Net and Gross as the headline (parallel with Task 4)

**Files:**
- Modify: `app/dashboard/components/analysis/FactorSummaryStrip.tsx`
- Test: `tests/dashboard/factor-summary-strip-source.test.ts`

**Interfaces:** Consumes `factorTileView`, `FUND_IN_FULL_CAPTION`, `HEDGE_DEFINITION`, `BASE_UNUSABLE_TEXT` from Task 2.

- [ ] **Step 1: Write the failing source pins**
  - `"Net and Gross are equal headline figures"`: the tile markup has the labels `Net` and `Gross`, each with a `<Pct` inside an element carrying `text-2xl font-semibold`; `view.headlineCaption` renders once under them.
  - `"split reads long · hedges, hedges in text-down"`: contains `"long "` and `" · hedges "`; the hedge `<Pct` has `className="text-down"`; the word `offset` does not appear in the file.
  - `"fund hedges get their own line"`: `of which funds` followed by a `<Pct`.
  - `"the note reads the shared constants"`: the file references `FUND_IN_FULL_CAPTION`, `HEDGE_DEFINITION` and `BASE_UNUSABLE_TEXT` and contains no copy of their text; "Net worth not on file" is gone.
  - `"Not rated names its base"`: contains `of this scope's gross exposure`.
  - Keep every existing pin.
- [ ] **Step 2: Run to verify they fail** — `npx vitest run tests/dashboard/factor-summary-strip-source.test.ts`, Expected: FAIL.
- [ ] **Step 3: Implement.** Tile body: factor label; a two-column row "Net" | "Gross", each a small label over a `text-2xl font-semibold tabular-nums` `<Pct digits={1}>`; the tier caption; the split line; "of which funds −X%" when `fundHedgePct` is not null; the Not rated line. The note under the grid: "Net exposure as % of net worth, options at delta, each name netted first." then `HEDGE_DEFINITION`, `FUND_IN_FULL_CAPTION`, and the existing heatmap and protection sentences.
- [ ] **Step 4: Run to verify they pass** — Expected: PASS.
- [ ] **Step 5: Commit** both files ("Factor tiles: net and gross headline, hedges wording").

### Task 4: Top-tier panel on the factor page (parallel with Task 3)

**Files:**
- Create: `app/dashboard/components/analysis/FactorTopTierPanel.tsx` (client)
- Modify: `app/dashboard/components/AnalysisView.tsx` (new prop `factorSummary: FactorExposureSummary | null`; layout branch)
- Modify: `app/dashboard/analysis/page.tsx` (pass `factorSummary ?? null`)
- Test: Create `tests/dashboard/factor-top-tier-panel-source.test.ts`; extend `tests/dashboard/diagnostics-phase-bc-layout.test.ts`

**Interfaces:**
- Consumes: `factorTopTierPanelView`, `FUND_IN_FULL_CAPTION`, `HEDGE_DEFINITION`, `NOT_PROTECTION_TEXT` (Task 2); `FactorExposureSummary` (Task 1).
- Produces: `export function FactorTopTierPanel(props: { row: FactorExposureSummaryRow | null; label: string; baseUsable: boolean }): JSX.Element` (`row` null = summary failed to load, T-R7).

- [ ] **Step 1: Write the failing source pins**
  - Panel: starts with `"use client"`; imports `Pct` and `Count` from `@/lib/privacy/components`; no `toFixed(` / `toLocaleString(`; no import from `lib/compute`, `lib/queries`, `lib/format` or `lib/db`; renders `SymbolLink` with `name.securityId` and `name.symbol`; renders `EmptySection` for `row === null` with "Top-tier exposure could not be loaded." and for the non-ok states with `stateText`; the four headline labels `Net`, `Gross`, `Long`, `Hedges & shorts` each with `<Pct`; group titles and subtotals from the view (`group.title`, `<Pct value={group.subtotalPct}`); legs through `<Pct`; `est.` rendered with a `title`; `netZeroCount` and `unmodelledCount` through `<Count`; hedge figures `className="text-down"`; references `FUND_IN_FULL_CAPTION`, `HEDGE_DEFINITION`, `NOT_PROTECTION_TEXT`.
  - AnalysisView: `showTopTier` is `isFactorMode && STRIP_FACTORS.includes(currentDimension)` and does NOT depend on `factorSummary` being present (T-R7). When true: `FactorTopTierPanel` renders; the `PieChart` card and the `Net exposure` badge do not; the Breakdown table sits inside `<details` with `<summary` text `All levels, including those not counted above`. When false, today's markup is unchanged (anchor with `anchorIndex` on `Allocation by`).
  - page.tsx: `<AnalysisView` receives `factorSummary=`.
- [ ] **Step 2: Run to verify they fail** — `npx vitest run tests/dashboard/factor-top-tier-panel-source.test.ts tests/dashboard/diagnostics-phase-bc-layout.test.ts`, Expected: FAIL.
- [ ] **Step 3: Implement.** Panel: title; a four-figure header (Net and Gross `text-2xl font-semibold`, Long and Hedges & shorts `text-lg`) in `grid-cols-2 md:grid-cols-4`; then two columns (`md:grid-cols-2`, stacked on a phone) "Long" and "Hedges & shorts", each with its groups (title, subtotal, rows of SymbolLink + `<Pct>`, legs on a smaller line under the name, "includes an estimate" when any leg has one); the zero and unmeasured count lines; then `HEDGE_DEFINITION`, `FUND_IN_FULL_CAPTION`, `NOT_PROTECTION_TEXT` as a caption. The `<details>` keeps the existing Breakdown markup and drill handler unchanged.
- [ ] **Step 4: Run to verify they pass** — Expected: PASS. Then `npx tsc --noEmit -p .` — Expected: no errors.
- [ ] **Step 5: Commit** the four source files and two tests ("Factor page: top-tier panel replaces the all-levels donut").

### Task 5: Browser check, docs, full suite

**Files:**
- Modify: `docs/DECISIONS.md` (2026-12-11 entry: T-R1…T-R14, the per-row → per-name change to the tile's long/offset, the Codex record)
- Modify: `CLAUDE.md` (one line under "Rules from the 2026-12-11 Diagnostics review": top-tier pages are name-netted within the tier; a row's tier is its own bucket; funds count in full and say so; the whole-book badge shows only on Classification and Growth vs Value)
- Modify: `docs/plans/TODO.md` (new items: fund look-through for factor tiers, needs a fund-holdings source; options rated differently from their underlying, a data check; the heatmap "offset" chip wording)

- [ ] **Step 1: Sandbox check.** `npm run sandbox -- up --task ai-exposure-review --worktree /Users/Yitzi/code/vanguard-skin-factor-tier`; open `/dashboard/analysis?view=diagnostics&scope=vanguard`. Check and screenshot:
  - The AI tile shows Net and Gross equally large, "of which funds", and its Net equals the panel's Net after the click.
  - The AI page: title with the present levels; Long and Hedges & shorts lists whose group subtotals add up to the header figures; fund puts under "Funds (ETFs and mutual funds)"; option-only names show their contract; "est." marks with a hover reason; no donut, no whole-book badge; the "All levels…" details closed, opening to the old table whose rows still open the drawer; Tab reaches the details summary and Enter opens it.
  - Every other strip factor uses the same layout; Growth vs Value and Classification keep the donut and the badge.
  - Switch scope to All, IBKR and Roth: figures change, no "NaN", empty tiers show their text.
  - "Hide amounts" on: every figure, subtotal, leg and count masked.
  - 375 px wide: the columns stack.
  Then `npm run sandbox -- down --task ai-exposure-review`.
- [ ] **Step 2: Write the docs** listed above (no owner figures).
- [ ] **Step 3: Full suite.** `bash scripts/verify.sh full --base main`. Expected: result=passed; report the count.
- [ ] **Step 4: Commit** the docs ("Docs: factor top-tier view rulings").

## Out of scope (recorded in TODO, Task 5)

- Fund look-through (counting only the relevant share of a sector or broad fund): needs stored fund holdings, which the app does not have.
- Options carrying their own factor rating that differs from their underlying's (T-R3): a data check, not a view rule.
- The heatmap's per-position "offset" chip wording.
- The Workspace macro card and the security page still weigh by market value (existing TODO D1).
- Default scope (Vanguard) is unchanged.

## Codex findings and how they were folded

1. Owner figures in the plan and fixtures (high): moved to `docs/private/`; fixtures use invented tickers and round amounts (Global Constraints, Task 2 tests).
2. Option ratings can differ from the underlying (high): T-R3 keeps Breakdown parity, nets only within the tier, tests both directions, TODO item.
3. Estimated option figures shown as precise (high): T-R9, per-leg `estimate`, "est." with its reason.
4. Unmeasurable positions look like an empty tier (high): T-R10, `topUnmodelledCount`, `unmeasured` state.
5. Two meanings of gross (medium): T-R13 names the Not rated base; the panel states name netting and the not-protection sentence.
6. Small names hidden while totals keep them (medium): T-R11 hides exact zero only, so lists add up; subtotal test.
7. Option-only names lose identity (medium): T-R8 shows legs for any option leg and separates display symbol from link target.
8. Hedge wording (medium): T-R6 `HEDGE_DEFINITION` defines hedges by negative exposure after netting.
9. Cross-task contract gaps (medium): exported constants in Task 2; leg rule and its test agree (one security → no legs); one caption source.
10. Labels too narrow (medium): "Funds (ETFs and mutual funds)", "Single securities", "bond" legs, `tierCaption` per factor.
11. Missing summary restored the old view; base wording (medium): T-R7 layout by capability with a load-failure state; T-R13 base text covers every unusable case.
12. Computational test gaps (medium): Task 1 adds short call, short put, overhedged, inverse fund, opposite-sign same option, conflicting ratings, null propagation.
13. Privacy and interaction tests (medium): partly accepted. The repo has no DOM test harness (source pins plus browser proof is the house pattern), so rendered assertions are not added; the Task 5 browser check now covers masking of every surface, scope switching, empty and unmeasured states, keyboard on the details, and tile-equals-panel totals.
