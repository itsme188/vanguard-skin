**Waiting on:** USER: look at Analysis > Diagnostics in the app, and run a full sync (TWS connect or the Full sync button) so Step 2.55 classifies the held securities still missing size or style; TODO D4 checks the result. USER decision (TODO D1): whether the macro-theme score, the security page's factor share and the narratives should move to signed delta exposure (today a put counts as positive exposure there). Carried over, still open: CLAUDE TODO "2026-12-08 TWS price dating" (d) live check and (f) Web API "C" probe; the open `decision` records in the register (`npm run inbox`).

# Session Handoff — for Codex review

> Rolling file, overwritten at each session close. Past handoffs: `git log -p docs/HANDOFF.md`.

Session: 2026-12-11. Analysis · Diagnostics review (owner: "too much is uncategorized; I don't see factors like AI"), built in three phases. Agent: Claude (Opus 5.5) controller and reviewer; Opus and Sonnet subagents built disjoint units.

## 1. Goal and files changed

Landed on `main` by fast-forward under the integration lock, then deployed:

- **`871fcfd0` Phase A, classification gaps.**
  - `lib/compute/fixed-income-or-cash.ts` (new): `isFixedIncomeOrCash` and its SQL twins; an option reads its underlying.
  - `lib/compute/classify-securities.ts`: static "US Treasury" stamp only for Treasuries; the AI write never overwrites a concurrent save; empty answers not stamped.
  - `lib/compute/classify-securities-sync.ts` (new): `runSecurityClassifySync`, AI at most once per security per Eastern day (`settings` row `security_classify_ai_attempts`).
  - `lib/tws/auto-refresh.ts`: full-sync Step 2.55 calls it.
  - `lib/queries/analysis.ts`: `analysisOwnSector` / `explodeHoldingForAnalysisSector` and `SECTOR_OWN_BUCKET_SQL`; Not applicable for size/style; `factorBucketSql` / `factorDisplayLevelSql`; heatmap `factor_not_applicable` flag.
  - `lib/queries/drill-down.ts`, `lib/compute/factors.ts` (tilts read the Breakdown's bucket expression), `lib/factors.ts`, `lib/analysis/percent-bases.ts`, `lib/compute/cash-equivalents.ts` (exports `normalizedSql`).
  - UI: `AnalysisView.tsx`, `FactorAnalysis.tsx`, `FactorHeatmap.tsx`, `analysis/ClassificationCard.tsx`.
- **`e98e7493`** plan for phases B and C (`docs/superpowers/plans/2026-12-11-diagnostics-phase-bc.md`).
- **`8e7f2401` Phases B and C.**
  - `lib/analysis/factor-summary-types.ts` (new, import-free contract), `lib/analysis/factor-tile-view.ts` (new).
  - `lib/queries/analysis.ts`: `getFactorExposureSummary`, `bookHoldingRowsSql` (twin of the Breakdown's holdings SQL), `getFactorHeatmap(..., { withDirection })`.
  - `lib/compute/exposure.ts`: additive option provenance (`ivSource`, price fallback).
  - `lib/factors.ts`: `FACTOR_TOP_TIER_LEVELS`, `STRIP_FACTORS`.
  - `app/dashboard/components/analysis/FactorSummaryStrip.tsx` (new), `FactorHeatmap.tsx` (offset chip), `app/dashboard/analysis/page.tsx` (strip, Sector / AI defaults, Market read-outs moved down), `AnalysisView.tsx`.
- **`4e0a33bb`** TODO and DECISIONS; this closeout commit adds the CLAUDE.md rules and this file.
- **Tests (all synthetic fixtures):** new `tests/compute/classify-securities-sync.test.ts`, `tests/compute/fixed-income-or-cash.test.ts`, `tests/queries/diagnostics-phase-a-classification.test.ts`, `tests/dashboard/diagnostics-phase-a-display.test.tsx`, `tests/queries/factor-exposure-summary.test.ts`, `tests/queries/factor-heatmap-direction.test.ts`, `tests/factors/factor-top-tier.test.ts`, `tests/analysis/factor-tile-view.test.ts`, `tests/dashboard/factor-summary-strip-source.test.ts`, `tests/dashboard/diagnostics-phase-bc-layout.test.ts`, `tests/dashboard/factor-heatmap-direction-chip.test.ts`; several existing tests updated (drill-down, tilt parity, empty-scope digests, today-page blocks).

No migration, no schema change, no new dependency, no Worker change.

## 2. Checks run and results

- `bash scripts/verify.sh full --base main` at `4e0a33bb`: passed in the worktree (1,918 files, 23,730 tests) and in the main checkout (23,732 tests; evidence stored per checkout). Type check clean.
- Sandbox browser checks (own DB copy, :3090) for each phase: Vanguard and All scopes; Not applicable rows; one Fixed Income row; drill-down counts equal row counts; strip AI tile equals the AI Breakdown's top-tier "Net exp %" rows; tile opens by click and keyboard Enter; offset chips on the heatmap; bookmarked `?dimension=` honoured; privacy mask covers the strip; 375px two columns with no horizontal scroll; no console errors.
- Deploy `npm run deploy --commit 4e0a33bb`: notarized, bundle gate passed, BUILD_ID matches on both sides, codesign verified, fresh :3099 listener answered `/login`. Not seen in the signed-in live app (sandbox only).
- Codex round 1 on each plan: REVISE, 14 findings each, all folded (review records in the plans).

## 3. Open concerns, rejected approaches, decisions

- **Not applicable is display only.** Rejected: writing it into `security_factors` (the macro tilts, scenarios and narratives read stored levels).
- **The strip keeps a twin of the Breakdown's holdings SQL** because a source pin requires the original to stay inside `getAllocationByDimension`; a parity test compares every factor and level. Change both.
- **Heatmap direction is opt-in**: cut-down test schemas call the same reader through `computeMacroFactorTilts`; opt-in keeps weight readers unchanged and saves a Greeks pass.
- **Estimated volatility and the no-price fallback are disclosed, not refused**, so the strip never disagrees with the Breakdown and the badge.
- **Growth vs Value is not on the strip**: the heatmap's style override and the Breakdown read it differently (TODO D2).
- **Known limit, unchanged:** a named scope that matches no account still resolves to every account (CLAUDE.md OPEN owner question).
- Follow-ups: TODO D1-D5.

## 4. Uncommitted changes and live-process state

- **Uncommitted changes:** none after this commit; `main` == `origin/main`.
- **Live app:** built from `4e0a33bb`, running on :3099.
- **Worktrees** (left for the user): this session's `.claude/worktrees/analysis-diagnostics-review-ad14bf` (branch fully on `main`), `november-statements-upload-6aa172`, `ibkr-23x5-audit-9bab1b`, `session-start-8163ca` (`plaid-session-dating`), `../vanguard-skin-qa-fix` (detached).
- **Sandboxes** for this session's tasks are stopped; no dev server left running.
- **Open QA PRs** #192-#201 await review; none is from this session.
- **Storage report:** scratch files older than 7 days total several hundred MiB (`npm run storage:report -- --trim-scratch` removes them); the USB copy was last synced 2026-11-16.

## 5. Agent and session

Claude Code (Opus 5.5) in the desktop app, local session; no claude.ai/code link.
