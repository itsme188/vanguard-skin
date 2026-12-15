**Waiting on:** USER: look at Analysis > Diagnostics > "Factor exposure at a glance" and the AI Exposure factor page in the installed app (not yet seen signed in). USER decisions, each a `decision` record: `factor-not-rated-base` (TODO D11: the Not rated line's base differs from the name-netted Gross; reword or change the base) and `factor-option-own-rating` (TODO D7: options rated apart from their underlying are not netted into the stock's line). Carried over, still open: `macro-factor-score-delta` (TODO D1), TODO D4 (watch the first full sync's Step 2.55), and the other `decision` records in `npm run inbox`.

# Session Handoff — for Codex review

> Rolling file, overwritten at each session close. Past handoffs: `git log -p docs/HANDOFF.md` (the 2026-12-11 Diagnostics phases A-C handoff is the previous version of this file).

Session: 2026-12-11 to 2026-12-14. After Diagnostics phases A-C shipped, the owner reviewed the AI factor tile: the net and gross figures did not stand out, and Low and Moderate names should not count toward "AI exposure" (only High and Very High). This session built a top-tier view for every strip factor. Agent: Claude (Opus 5.5) planner, controller and reviewer; Opus and Sonnet subagents built tasks through subagent-driven development, in worktree `vanguard-skin-factor-tier` (removed after landing).

## 1. Goal and files changed

Goal: a factor tile and factor page count only the top tier (`isFactorTopTier`), netted by name, with Net and Gross as the headline, and list the names behind Long and "Hedges & shorts".

Commits, landed on `main` by fast-forward under the integration lock, pushed, deployed:

- `65b8182e` plan `docs/superpowers/plans/2026-12-11-factor-top-tier-view.md` (Codex: REVISE, 13 findings, folded or answered in its record).
- `afe89609`, `42702396` — `lib/queries/analysis.ts` (`getFactorExposureSummary`: name-netted top tier with names and legs; cash-equivalent funds never top-tier names), `lib/analysis/factor-summary-types.ts`.
- `0d915eeb`, `bc800290`, `dd3392c1` — `lib/analysis/factor-tile-view.ts` (view helpers and the one copy of the sentences: `FUND_IN_FULL_CAPTION`, `HEDGE_DEFINITION`, `BASE_UNUSABLE_TEXT`, `UNMEASURED_SUFFIX`, `NET_ZERO_SUFFIX`, `tierCaption`), `app/dashboard/components/analysis/FactorSummaryStrip.tsx` (large Net and Gross).
- `28bdb302`, `3c8e6e16`, `02ef1d9a` — `app/dashboard/components/analysis/FactorTopTierPanel.tsx` (new), `app/dashboard/components/AnalysisView.tsx`, `app/dashboard/analysis/page.tsx`, `lib/analysis/percent-bases.ts` (`PERCENT_BASIS.breakdownCaptionTopTier`).
- `6c907317` — strip Net and Gross wrap instead of touching (`flex flex-wrap`, `min-w-0`).
- `7e252d4e` — empty state when every top-tier name nets to zero; TODO wording.
- `10786b67`, `542010cf` — `docs/DECISIONS.md` "2026-12-11 (later) — Factor top-tier view", `CLAUDE.md` (one sub-bullet under the 2026-12-11 rules), `docs/plans/TODO.md` D6-D12.
- `69c80d0d` — TODO records the view as built (the deploy preflight's TODO check).
- Tests (synthetic fixtures only): `tests/queries/factor-exposure-summary.test.ts`, `tests/analysis/factor-tile-view.test.ts`, `tests/dashboard/factor-summary-strip-source.test.ts`, `tests/dashboard/factor-top-tier-panel-source.test.ts`, `tests/dashboard/factor-top-tier-panel-render.test.tsx`, `tests/dashboard/diagnostics-phase-bc-layout.test.ts`, `tests/dashboard/analysis-percent-bases-u18.test.ts`.

No migration, no schema change, no new dependency, no Worker change.

## 2. Checks run and results

- `bash scripts/verify.sh full --base main` at `69c80d0d` in the main checkout: passed, 1,920 files, 23,800 tests (9 todo). Type check clean at `542010cf`.
- Per-task reviews for every task; final whole-branch review (Opus): 0 Critical, 0 Important, 5 Minor (two fixed in `7e252d4e` with a clean re-review, two to TODO D11/D12, one recorded as a ruling).
- Sandbox browser check on a copy of the live database: AI page title names Very High and High; lists add up to the headline within rounding; the all-levels table starts closed; drill-down opens; privacy mode masks every figure; All, IBKR and Roth scopes render; 375px and 1280px-with-chat-rail layouts. The nets-to-zero empty state is covered by tests only.
- Deploy `npm run deploy -- --task ai-exposure-review --commit 69c80d0d`: notarized, bundle gate passed, BUILD_ID matches on both sides, codesign verified, fresh :3099 listener answered `/login`; the new panel text is in the installed bundle. Not seen in the signed-in live app.

## 3. Open concerns, rejected approaches, decisions

- Rulings T-R1 to T-R14 and the execution rulings are in `docs/DECISIONS.md` 2026-12-11 (later). Key ones: a row's tier is its own bucket (Breakdown parity, T-R3), funds count in full under their own rating and the page says so (T-R5), only an exact-zero name is hidden and it is counted (T-R11).
- **Changed figure:** the tile's long and offset were per row; they are now per name. Both shrink by the same amount; Net is identical.
- **Rejected:** keeping the all-levels donut as the page's main view (it is what hid the top tier); a whole-book badge on top-tier pages.
- **Correction made during the session:** I told the owner every ruling was in DECISIONS.md before two were; both were added in `542010cf` before the merge.
- **Not done:** fund look-through (D6, no fund-holdings source); estimate reason is hover-only and unreachable on touch (D9, should be done soon, the owner reads on an iPhone).
- Follow-ups: TODO D6-D12.

## 4. Uncommitted changes and live-process state

- **Uncommitted changes:** none after this commit; `main` == `origin/main`.
- **Live app:** built from `69c80d0d`, running on :3099.
- **Worktrees** (left for the user): `november-statements-upload-6aa172`, `ibkr-23x5-audit-9bab1b`, `session-start-8163ca` (`plaid-session-dating`), `../vanguard-skin-qa-fix` (detached). This session's worktree and branch are removed.
- **Sandboxes:** stopped; no dev server left running.
- **Open PRs:** QA PRs #175-#201 await review; none is from this session. Open issue #34 is unrelated.
- **Storage report:** scratch files older than 7 days total several hundred MiB (`npm run storage:report -- --trim-scratch`); the USB copy was last synced 2026-11-16.

## 5. Agent and session

Claude Code (Opus 5.5) in the desktop app, local session; no claude.ai/code link.
