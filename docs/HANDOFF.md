**Waiting on:** CLAUDE (next session): TODO item "2026-12-08 TWS price dating" (d), the live check. Read the first in-session TWS or Web API rows after the 2026-12-10 deploy and the next morning's pre-open rows: a TWS row dated today is a live mark; a close is dated on the session it describes; a Web API contract IBKR marks "C" is dated on the previous trading day. Then (f), a read-only Web API probe of the "C" marker between 16:00 and 20:00 Eastern on a trading day. Carried over: the open `decision` records in the register (`npm run inbox`). No new question for the user.

# Session Handoff — for Codex review

> Rolling file, overwritten at each session close. Past handoffs: `git log -p docs/HANDOFF.md`.

Session: 2026-12-08 to 2026-12-10. November statement import, then prices dated by the session they describe, the matured-bond purge, and two live repairs. Agent: Claude (Opus 5.5), working directly in one worktree.

## 1. Goal and files changed

Goals:

1. Import the November 2026 statements (both Vanguard PDFs and the IBKR activity CSV) with the import skill. Done 2026-12-08: zero delta on every account. The canonical CSVs and the gate report are in the gitignored statement folder. This was a data import, so it made no code change.
2. Fix two bugs found during the import:
   - TWS price rows sat one session behind, because IBKR's CLOSE tick holds the previous session's close until about 20:15 Eastern.
   - The matured-bond purge deleted statement-sourced holdings rows.
3. Extend the dating rule to the remaining writers: the streaming Save and the two IBKR Web API writers.

Landed on `main` by fast-forward, under the integration lock:

- **`bdddc821`** (deployed 2026-12-08/09):
  - `lib/tws/snapshot.ts`: `datedSnapshotPrices`, the dating rule.
  - `lib/tws/positions.ts`: the broker mark is stored only inside the session.
  - `lib/tws/types.ts`, `lib/calendar/market-session.ts`.
  - `lib/mutations/matured-bonds.ts`: never deletes a statement row.
  - `lib/queries/latest-holdings.ts`: leaves out a matured security with `unmaturedSecuritySql`, and is built per call.
  - Callers of the predicate: `lib/compute/daily-valuation.ts` (the statement-bond carry stops on the maturity day), `lib/queries/analysis.ts`, `lib/digest/anomalies.ts`, `app/dashboard/components/SignificantMovesCard.tsx`.
- **`50851efa`**: docs only. The 23x5 premise check: a read-only TWS probe on its own client id found the CLOSE tick still holds the previous session's close between 16:00 and 20:00.
- **`e6041bff`**: repair scripts.
  - `lib/repair/tws-price-session-lag.ts` and `scripts/repair-tws-price-session-lag.ts`.
  - `lib/repair/matured-bond-statement-rows.ts` and `scripts/repair-matured-bond-statement-rows.ts`.
  - Both take `REPAIR_DB_PATH` or `--db`, and do a dry run unless given `--apply`.
- **`1bf62661`** (deployed 2026-12-10):
  - `lib/ibkr/quote-dating.ts` (new): `datedWebApiLastPrice` and `webApiMarkIsToday`.
  - `lib/ibkr/market-data.ts`: the parser keeps IBKR's "C"/"H" marker on field 31 as `lastMarker`.
  - `lib/ibkr/refresh.ts`: the quote writer and the holdings writer's mark.
  - `lib/tws/streaming.ts`: the Save goes through `datedSnapshotPrices` and no longer stores the bid as a price.
- **Tests:** new files `tests/ibkr/quote-dating.test.ts`, `tests/tws/streaming-session-dating.test.ts`, `tests/repair/*`, `tests/repo/latest-holdings-built-per-call.test.ts` and `tests/mutations/matured-bonds.test.ts`, plus updated callers. All fixtures are synthetic. Ten older IBKR/TWS tests ran on the real clock and now inject a mid-session clock.
- **Docs:** `CLAUDE.md` (the "A TWS price is dated by the session it describes" rule; the matured-bond rule), `docs/DECISIONS.md` (2026-12-08 and 2026-12-09 entries), `docs/plans/TODO.md`, and this file.

No migration, no schema change, no new dependency, no Worker change.

## 2. Checks run and results

- **Full suite**, `bash scripts/verify.sh full --base main` on `1bf62661`:
  - Worktree: passed, 1,907 files and 23,620 tests.
  - Main checkout, same commit: passed, 23,622 tests. Its evidence is stored separately.
- **Type check:** clean outside the generated `.next` types.
- **Deploy**, `npm run deploy` from `1bf62661` on 2026-12-10:
  - Notarized; the bundle check passed; the build id matches on both sides; codesign verified.
  - A fresh listener started on :3099, and its login page answered.
  - `server.log` shows a clean start at 10:26 Eastern.
- **Live repairs** (the owner said yes to each; both rehearsed on a backup copy first, then run against live):
  - TWS rows that equalled the previous session's bar close were replaced with their own day's bar close, and daily valuations were recomputed. Every snapshot-anchor total was unchanged.
  - The statement rows of two matured bills were restored under their original keys and batches.
  - The counts are in the gitignored `docs/private/2026-12-09-repair-rehearsal-tws-prices-matured-bills.md`.
- **Not done:** a browser check of the new writers. The streaming Save needs a live TWS stream, and the rule depends on the time of day. The real check is item (d) above.

## 3. Open concerns, rejected approaches, decisions

- **A Web API "C" read after the close is skipped, not stored.** The TWS close-tick roll time was checked live; the Web API's was never checked, and a wrong date is worse than a missing row. This only matters for a manual evening Web API refresh, because the timer runs 09:30-16:00. TODO (f) is the probe that would settle it.
- **Foreign listings keep `tickPriorityFor`, stamped today.** The session rule applies only to US-dollar listings. An option counts as US-dollar in the Web API writers.
- **Rejected: stamping a CLOSE tick "today" before 20:00.** That was the bug. Also rejected: deleting matured-bond rows to hide them; the reader leaves them out instead.
- **The streaming Save count can now be two rows for one security** (yesterday's close and today's last). The button's wording still fits; there was no UI change.
- **Still open from the 2026-11-27 work:** TODO T7.3, a weekday evening with TWS connected after 20:30.

## 4. Uncommitted changes and live-process state

- **Uncommitted changes:** none after this handoff commit. `main` == `origin/main`.
- **Live app:** the installed app is built from `1bf62661`, running on :3099.
- **Worktrees** (left for the user to decide):
  - `.claude/worktrees/november-statements-upload-6aa172` (this session; its branch is fully on `main`).
  - `.claude/worktrees/ibkr-23x5-audit-9bab1b`.
  - `.claude/worktrees/session-start-8163ca` (`plaid-session-dating`).
  - `../vanguard-skin-qa-fix` (detached).
- **No dev servers** were left running by this session.
- **Open QA PRs:** #192-#201 (and older) await review; none is from this session.

## 5. Agent and session

Claude Code (Opus 5.5) in the desktop app. Local session `ccf4a095-2a51-4889-a450-4c6885fef1b4`; no claude.ai/code link (a local session).
