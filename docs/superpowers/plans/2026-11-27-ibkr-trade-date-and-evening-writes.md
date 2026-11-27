# IBKR Trade Date and Evening Live Writes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Date every IBKR US-stock fill on the trade date IBKR books it to. Stop live syncs between 20:00 and midnight Eastern from storing next-trade-date state under today's date. Both land before IBKR's 23x5 schedule starts on 2026-12-06.

**Architecture:**
- **Trade date.** One pure rule turns a statement clock stamp into a trade date: 20:00 Eastern or later, or a closed day, rolls to the next NYSE trading day. The parser, the replay ordering and a rehearsable repair all read it. The repair works only from the original statement files.
- **Evening writes.** A second pure rule, `liveWriteSkipReason`, extends the existing closed-day skip in every live writer with an "after the trade-date rollover" skip. Each writer checks it again just before it writes.

**Tech Stack:** TypeScript 5, better-sqlite3, Vitest (in-memory SQLite), Next.js 16 routes, React 19 client components.

**Spec:** this plan's Design section. It rests on the 23x5 audit of 2026-11-27 (session transcript) and a Codex design review (REVISE, 12 findings, folded below as R1–R12). IBKR's rule that fills from 20:00 to midnight Eastern take the next trading day's date: https://www.interactivebrokers.com/en/trading/us-overnight-trading.php

## Design

**Problem 1: trade date.**
- `parseDatetime` in `lib/import/parsers/ibkr-activity.ts` keeps the calendar date of the Trades "Date/Time" column. IBKR books a US-stock fill at 20:00 Eastern or later to the NEXT trade date.
- Statements already file such fills by trade date: a Sunday-evening fill arrived with the next month's statement. So stored rows are wrong today, and 23x5 will make many more.
- Affected: holding period (long-term vs short-term), the wash-sale window, the broker reconciliation (exact-date match), statement-month anchors and lot drift, the split end-of-day rule, and trade reviews.
- `ibkrTradeDirectionNote` keeps the clock stamp only when the row has an O or C code (R3). A row without one loses the time stamp for good.

**Problem 2: evening writes.** On a weekday from 20:00 to midnight these writers stamp holdings, prices and the account value with `todayET()`: the TWS sync, the Step 3 price snapshot, the streaming Save and the Web API writers. By then, positions and the account value already include next-trade-date fills and marks. Overnight trading moves the account value while the price rows stay put, and the gap becomes fake cash on today's row.

**Rulings** (agent rulings, reversible; the owner can overturn any in review):

- **D1. The rule.** The trade date is the clock date when the Eastern time is before 20:00 and the clock date is a trading day. Otherwise it is `nextTradingDay(clockDate)`. It applies only when all three hold:
  - the Trades row's Asset Category is "Stocks" (stocks and ETFs);
  - its Currency is USD;
  - the statement's `WhenGenerated` field ends in ` EST` or ` EDT` (R1). Real statements carry it, for example `"2026-08-03, 16:57:47 EDT"`. IBKR prints statement times in the same zone as `WhenGenerated`.

  Every other row keeps its clock date:
  - A row outside the scope that is stamped 20:00 or later, or on a closed day, gets a parser warning naming the reason (foreign stock, option, unknown time zone). Options do not trade overnight, so an evening option stamp is itself suspicious.
- **D2. Calendar coverage (R2).**
  - Add the 2024 and 2025 NYSE full closures. Read them from NYSE's published calendar only, cross-check against the stored SPY daily bars, and have the owner confirm the list.
  - `nyseClosuresCover(from, to)` is true only when every date in the interval falls inside the first-to-last covered year.
  - The parser and the repair refuse to roll (keep the clock date, warn, or list) when the interval from the clock date to the result is not covered.
- **D3. Identity (R4, R9).** The source key keeps the CLOCK date, so re-importing an older statement still dedupes. Only `transactions.trade_date` moves.
  - Every Trades row also gets an `IBKR execution time: YYYY-MM-DD HH:MM:SS` note line, written whether or not it has an O or C code (R3).
  - The direction backfill matcher (`lib/mutations/ibkr-trade-direction.ts`) accepts a stored date equal to either the parser's trade date or its clock date.
- **D4. Scope.** The rule applies to the Trades section only. Corporate Actions keep their stamp date: splits are stamped after the close, about 20:25, and rolling one to D+1 would replay D+1 trades before it. Dividends, Interest, Fees, Deposits and Transfers carry plain dates.
- **D5. Replay order (R7).** Within one trade date the order is:
  1. buys with no execution time;
  2. fills from earlier calendar days that belong to this trade date, by full stamp;
  3. fills on the trade date itself, by full stamp;
  4. sells with no execution time.

  One helper builds the key, and the three copies of the current `startsWith` check all call it.
- **D6. Evening writes (R5).** After the rollover (`TRADE_DATE_ROLLOVER_ET` = "20:00") on a trading day, nothing is written dated today by any of these:
  - the TWS positions sync (holdings, its `marketPrice` rows, the account-value snapshot);
  - the Step 3 price snapshot (`fetchSnapshotPrices`);
  - the streaming Save;
  - the Web API holdings writer;
  - the Web API quote prices.

  Security metadata and `security_quotes` still update, exactly as on a closed day. The reason is `"after_trade_date_rollover"`. Rows are never dated tomorrow (keeps the 2026-10-09 rule).
  - Cost: if nothing synced between 16:00 and 20:00, today's TWS close is not captured that evening.
  - Task 7's live check decides whether Step 3 may later write close ticks after 20:00.
- **D7. Late writes (R6).** Each writer checks the gate when it starts AND again just before its write transaction, through an injected `clock: () => Date`. A request that starts at 19:59 and writes at 20:01 writes nothing dated.
- **D8. Repair evidence (R3, R8).** Historical rows are re-dated only from the original statements. The repair:
  - re-parses them through a manifest in the direction backfill's format, `[{ batchId, path }]`, checking each batch's filename;
  - matches rows by `(import_batch_id, source_key)`, then checks symbol, quantity and amount;
  - re-dates a row only when its stored `trade_date` equals the parsed clock date;
  - writes the execution-time note line where it is missing.

  A row the statements do not explain is listed and left alone: unmatched, a date neither clock nor trade date, or out of scope. The apply step re-checks every planned row's id, batch, source key, symbol, quantity, amount, stored date and notes inside the transaction, and refuses the whole apply on any difference. It bumps `tax_input_generation` once, and only when at least one row changed. The live run is owner-gated (Task 7).
- **D9. Saved reviews.** Saved trade reviews are not rewritten. A re-dated round trip shows the existing pairing-mismatch warning (2026-09-06 rule), and the repair lists the affected ones.

## Global Constraints

- Run every Node command with `PATH=/opt/homebrew/opt/node@24/bin:$PATH` from the repo root.
- Tests use in-memory SQLite (`:memory:`) with `runMigrations`. A test that needs "today" calls `todayET()`. A test that needs a time of day injects a clock.
- Never cut a UTC day (`toISOString().slice(0, 10)`) under `app/` or `lib/`. Never use SQLite `date('now')` against a date column.
- The repo is PUBLIC. Committed docs, tests and fixtures carry no real figures, counts, dates of real fills, account identifiers or local paths. Use the synthetic symbol `TEST`. Before every commit, scan the staged diff for 7+ digit or comma-grouped numbers and for account ids (R12).
- New `scripts/repair-*.ts` take their database from `REPAIR_DB_PATH` or `--db` and print the path first (`tests/repo/repair-scripts-rehearsable.test.ts`). Dry run is the default; `--apply` writes.
- NYSE closure dates are added only from the exchange's calendar, never derived.
- Commit messages go through `git commit -F <file>`. Pathspec commits only; no `git stash`.
- Existing `"market_closed"` wording stays byte-identical everywhere.

## Review Focus

1. A fill stamped exactly `20:00:00` rolls; `19:59:59` does not.
2. A fill on the evening before a full holiday (Wed before Thanksgiving, Dec 31) rolls past the holiday and the weekend. A Friday-evening and a Sunday-evening fill that both roll to Monday replay Friday first.
3. A legacy row whose stored `trade_date` still equals its evening clock date (code shipped, repair not run yet) keeps its broker time in the replay.
4. A foreign-currency stock or an option stamped 21:00 keeps its clock date and produces a warning; so does any row in a statement whose `WhenGenerated` carries no Eastern zone.
5. A caller passing an explicit past `asOfDate` is never skipped by the rollover rule. A request that crosses 20:00 between fetch and write stores nothing dated.

Each line's test is in the owning task.

---

### Task 1: The trade-date rule and calendar coverage

**Files:**
- Create: `lib/calendar/trade-date-rollover.ts`
- Modify: `lib/calendar/market-holidays.ts`
  - Add the 2024 and 2025 entries to `NYSE_FULL_CLOSURES`, with a source comment and the read date.
  - Add `nyseClosuresCover`.
- Test: `tests/calendar/trade-date-rollover.test.ts`

**Interfaces:**
- Produces:
  - `TRADE_DATE_ROLLOVER_ET = "20:00"`: HH:MM, Eastern.
  - `parseExecutionStamp(clockStamp: string): { date: string; time: string } | null`. Accepts `"YYYY-MM-DD, HH:MM:SS"` or `"YYYY-MM-DD HH:MM:SS"`; returns null otherwise.
  - `tradeDateOfExecution(clockStamp: string): { tradeDate: string; rolled: boolean } | { refused: "unreadable" | "calendar_not_covered" }`. It assumes an in-scope (US stock, Eastern) stamp; Task 2 checks the scope.
  - `nyseClosuresCover(from: string, to: string): boolean`.

- [ ] **Step 1: Read the 2024 and 2025 closures from the NYSE calendar.**
  - Cross-check each one with a read-only query of the stored SPY daily bars: no bar on each listed closure, and a bar on every other weekday of the year.
  - Put the list in the step's commit message for the owner to confirm.
  - If NYSE no longer publishes a year, stop and ask the owner for a source. Do not derive one.
- [ ] **Step 2: Write the failing test.**

```ts
it.each([
  ["2026-12-07, 22:30:00", "2026-12-08"], // Mon evening
  ["2026-12-07, 19:59:59", "2026-12-07"],
  ["2026-12-07, 20:00:00", "2026-12-08"], // boundary rolls
  ["2026-12-07 04:15:00", "2026-12-07"],  // space form
  ["2026-12-06, 18:30:00", "2026-12-07"], // Sunday early window
  ["2026-11-30, 21:30:00", "2026-12-01"], // month crossing
  ["2026-11-25, 22:00:00", "2026-11-27"], // eve of Thanksgiving
  ["2026-12-04, 20:15:00", "2026-12-07"], // Friday evening
  ["2026-12-31, 21:30:00", "2027-01-04"], // year end
  ["2024-07-03, 21:00:00", "2024-07-05"], // needs the added 2024 closures
])("%s -> %s", (stamp, want) =>
  expect(tradeDateOfExecution(stamp)).toEqual({ tradeDate: want, rolled: want !== stamp.slice(0, 10) }));
it("refuses an unreadable stamp", () =>
  expect(tradeDateOfExecution("12/07/2026")).toEqual({ refused: "unreadable" }));
it("refuses outside the covered years", () => {
  expect(tradeDateOfExecution("2027-12-31, 21:00:00")).toEqual({ refused: "calendar_not_covered" });
  expect(tradeDateOfExecution("2023-12-29, 21:00:00")).toEqual({ refused: "calendar_not_covered" });
});
it("checks the whole interval", () => {
  expect(nyseClosuresCover("2024-01-02", "2027-12-31")).toBe(true);
  expect(nyseClosuresCover("2027-12-31", "2028-01-03")).toBe(false);
});
```

- [ ] **Step 3: Run it and confirm it fails.**

Run `PATH=/opt/homebrew/opt/node@24/bin:$PATH npx vitest run tests/calendar/trade-date-rollover.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 4: Implement.**
  - Compare the HH:MM slice of the stamp with the rollover time.
  - Roll with `nextTradingDay`.
  - Check `nyseClosuresCover(clockDate, result)` before returning a rolled date.
  - A same-day result inside a covered year needs no roll, but still needs `nyseClosuresCover(date, date)`.
- [ ] **Step 5: Run it and confirm it passes.**

Run the same test, then `tests/calendar`. Expected: PASS. The added closures can change other calendar tests' expectations; fix any that read 2024–2025 days, and say so in the commit.
- [ ] **Step 6: Commit.**

---

### Task 2: Parser dates in-scope Trades by trade date and keeps the execution time

Depends on Task 1. Can run in parallel with Tasks 3, 4 and 5.

**Files:**
- Modify:
  - `lib/import/parsers/ibkr-activity.ts`: the Trades loop (~350–430), plus reading `WhenGenerated` from the Statement section.
  - `lib/import/ibkr-trade-direction.ts`: add `ibkrExecutionTimeNote`, `readIbkrExecutionTime`.
  - `lib/mutations/ibkr-trade-direction.ts:22`: the date check accepts the trade date or the clock date.
- Test:
  - `tests/import/parsers/ibkr-activity-trade-date.test.ts`: inline CSV. Copy the `Statement` and `Trades` header layouts from `tests/fixtures/ibkr-activity-sample.csv`. Synthetic symbol `TEST`.
  - `tests/import/ibkr-trade-date-reimport.test.ts`: commit-level.

**Interfaces:**
- Consumes: `tradeDateOfExecution`, `parseExecutionStamp` (Task 1).
- Produces:
  - `ibkrExecutionTimeNote(dateTime: string): string | undefined`. Returns `"IBKR execution time: YYYY-MM-DD HH:MM:SS"`, or undefined when the stamp is unreadable.
  - `readIbkrExecutionTime(notes: string | null | undefined): string | null`. Reads the execution-time line first, then falls back to the direction note's `time` when that is not `""`.
  - Parsed Trades rows carry the execution-time line in `notes`, joined with any direction note by `"\n"`.

- [ ] **Step 1: Write the failing parser tests.** The statement uses `WhenGenerated "2026-12-31, 10:00:00 EST"` unless stated otherwise.
  - A USD stock BUY stamped `"2026-12-07, 22:30:00"`:
    - `tradeDate === "2026-12-08"`;
    - `sourceKey` starts with `"ibkr:trade:2026-12-07:TEST:"`;
    - `readIbkrExecutionTime(notes) === "2026-12-07 22:30:00"`.
  - A row with an empty Code column still gets the execution-time line.
  - A USD stock stamped `"2026-11-30, 21:30:00"` gives `"2026-12-01"`.
  - A stamp of `"2026-12-07, 15:59:00"` keeps `"2026-12-07"`.
  - Review Focus 4: a JPY stock row and an option row, both stamped `"2026-12-07, 21:00:00"`, keep `"2026-12-07"`, each with a warning containing `"not rolled"`.
  - Review Focus 4: the same USD row in a statement whose `WhenGenerated` ends in `" JST"` keeps `"2026-12-07"` with a warning naming the time zone.
  - A Corporate Actions split stamped `"2026-12-07, 20:25:00"` keeps `"2026-12-07"`.
  - A row stamped `"2028-01-03, 21:00:00"` keeps its clock date, with a warning containing `"NYSE holiday calendar"`.
- [ ] **Step 2: Write the failing commit-level test** (in-memory database, the import engine's commit path the existing import tests use).
  - Commit the statement once, then commit it again. The second commit inserts zero rows, and the stored row has trade date `2026-12-08`.
  - Undo the batch. The row is gone.
  - `backfillIbkrTradeDirection` on a hand-inserted legacy row (trade_date `2026-12-07`, the same source key) matches it instead of refusing.
- [ ] **Step 3: Run both tests and confirm they fail.**

Run `PATH=/opt/homebrew/opt/node@24/bin:$PATH npx vitest run tests/import/parsers/ibkr-activity-trade-date.test.ts tests/import/ibkr-trade-date-reimport.test.ts`.
- [ ] **Step 4: Implement.**
  - Read `WhenGenerated` once.
  - In the Trades loop, compute the clock date (for the source key) and the trade date (D1/D2 scope, then Task 1).
  - Add the notes lines and the warnings.
  - Widen the backfill date check.
- [ ] **Step 5: Run `tests/import` and `tests/mutations` and confirm they pass.** If an existing fixture has an evening stamp, update its expected date and say so in the commit.
- [ ] **Step 6: Commit** (privacy scan first).

---

### Task 3: One replay-order key

Depends on Tasks 1 and 2: it needs `readIbkrExecutionTime`, so it starts after Task 2 commits. Can run in parallel with Tasks 4 and 5.

**Files:**
- Modify:
  - `lib/import/ibkr-trade-direction.ts`: add the helper.
  - `lib/compute/tax-lots.ts:969-973` (`tradeOrder`).
  - `lib/trade-review/market-context.ts:884-887`.
  - `scripts/repair-ibkr-mixed-trade-splits.ts` (~251, the same `startsWith` check).
- Test: extend `tests/import/parsers/ibkr-trade-direction.test.ts` and `tests/compute/tax-lots-direction.test.ts`.

**Interfaces:**
- Consumes: `tradeDateOfExecution` (Task 1), `readIbkrExecutionTime` (Task 2).
- Produces: `ibkrTradeOrderKey(executionTime: string | null, tradeDate: string, opening: boolean): string`, compared only between events of one trade date.

| Phase | When | Key |
|---|---|---|
| 0 | no usable time, opening | `"0"` |
| 1 | stamp date is before `tradeDate` and its rolled trade date equals `tradeDate` | `"1 " + full stamp` |
| 2 | stamp date equals `tradeDate`; covers legacy rows | `"2 " + full stamp` |
| 3 | no usable time, closing | `"3"` |

Any other stamp counts as "no usable time".

- [ ] **Step 1: Write the failing tests.**
  - `ibkrTradeOrderKey("2026-12-07 22:30:00", "2026-12-08", false) === "1 2026-12-07 22:30:00"`.
  - The same stamp with `"2026-12-07"` gives `"2 2026-12-07 22:30:00"` (legacy, Review Focus 3).
  - A `null` time gives `"0"` when opening and `"3"` when closing.
  - A stamp from `"2026-12-02 10:00:00"` against `"2026-12-08"` gives `"0"` or `"3"`.
  - Review Focus 2: the Friday `"2026-12-04 20:15:00"` key sorts before the Sunday `"2026-12-06 18:30:00"` key, both against `"2026-12-07"`.
  - In `tax-lots-direction.test.ts`, give the `trade()` helper a `clock` argument. Then:
    - a SELL with code `"O"` dated `2026-12-08`, clock `2026-12-07 22:30:00`;
    - a BUY with code `"C"` dated `2026-12-08` at `10:00:00`;
    - expect no `"unmatched closing quantity"` warning, and one sale with `is_short === 1`. Today the cover replays first, so this fails.
- [ ] **Step 2: Run them and confirm they fail.**

Run `PATH=/opt/homebrew/opt/node@24/bin:$PATH npx vitest run tests/import/parsers/ibkr-trade-direction.test.ts tests/compute/tax-lots-direction.test.ts`.
- [ ] **Step 3: Implement the helper and replace the three `startsWith` sites.**
  - The repair script keeps refusing rows that fall into phase 0 or 3.
  - Before replacing, read `ReplayKey` and `compareReplayKeys` in `market-context.ts` to confirm they compare the date first.
- [ ] **Step 4: Run `tests/compute tests/trade-review tests/scripts tests/import` and confirm they pass.**
- [ ] **Step 5: Commit.**

---

### Task 4: Evidence-based, rehearsable repair of stored trade dates

Depends on Tasks 1 and 2. Can run in parallel with Tasks 3 and 5. Its live use is Task 7.

**Files:**
- Create: `lib/repair/ibkr-overnight-trade-dates.ts`, `scripts/repair-ibkr-overnight-trade-dates.ts`
- Test: `tests/scripts/repair-ibkr-overnight-trade-dates.test.ts`

**Interfaces:**
- Consumes:
  - `parseIbkrActivity` (Task 2 behaviour);
  - `readIbkrExecutionTime` (Task 2);
  - `bumpTaxInputGeneration` (`lib/compute/tax-convention.ts:100`);
  - the manifest validation of `scripts/backfill-ibkr-trade-direction.ts`: copy its checks, with no shared state.
- Produces:
  - `planIbkrTradeDateRepair(db, statements: Array<{ batchId: number; filename: string; parsed: ParsedTransaction[] }>): IbkrTradeDateRepairPlan`. The plan holds:
    - `changes: Array<{ id; batchId; sourceKey; symbol; quantity; amount; from; to; notesBefore: string | null; notesAfter: string; crossesMonth: boolean }>`;
    - `unexplained: Array<{ id: number; reason: "no_statement_row" | "date_mismatch" | "out_of_scope" | "calendar_not_covered" }>`;
    - `affectedRoundTrips: number[]`.
  - `applyIbkrTradeDateRepair(db, plan): { updated: number; taxInputGeneration: number | null }`.
    - It runs in one transaction and re-reads every change row's id, batch, source key, symbol, quantity, amount, `trade_date` and `notes`; any difference throws and nothing is written.
    - It writes `trade_date` and `notes` only.
    - It bumps the generation once, and only when `updated > 0`; otherwise it returns `taxInputGeneration: null`.

- [ ] **Step 1: Write the failing tests.** Seed with the import commit path from Task 2's test, then rewrite the seeded rows' dates to the legacy clock date to simulate pre-fix rows.
  - An evening row plans `from` clock date and `to` trade date; a Nov 30 21:30 row has `crossesMonth: true`.
  - A legacy row whose old notes have no execution-time line gets `notesAfter` with that line, and its direction line is kept.
  - A stored row with no matching statement row is `no_statement_row`.
  - A stored date that is neither the clock date nor the trade date is `date_mismatch`.
  - A row with a 15:00 stamp plans nothing.
  - After apply:
    - `source_key`, quantity and amount are unchanged;
    - the generation went up by exactly 1;
    - a second plan is empty;
    - applying the empty plan returns `taxInputGeneration: null` and leaves the setting unchanged.
  - Editing one row's notes between plan and apply makes apply throw, with zero rows changed.
  - A `trade_roundtrips` row matching a re-dated row's security and old date is listed and not written.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement the library, then the script.**
  - Required flags: `--db` or `REPAIR_DB_PATH`, and `--manifest`.
  - It prints the database path first.
  - Dry run prints counts only: changes, month-crossers, each unexplained reason, affected round trips. No amounts, symbols or dates.
  - `--apply` takes a backup through `takeBackup`, applies, then prints `next: rehearse scripts/recompute-tax-lots-v2.ts on this same database`.
- [ ] **Step 4: Run the new test and `tests/repo/repair-scripts-rehearsable.test.ts`; confirm both pass.**
- [ ] **Step 5: Commit** (privacy scan first).

---

### Task 5: Evening live-write gate

Depends on Task 1 for `TRADE_DATE_ROLLOVER_ET` only. Can run in parallel with Tasks 2, 3 and 4.

**Files:**
- Create: `lib/calendar/live-write-gate.ts`, `lib/ui/live-write-skip-message.ts`
- Modify:
  - `lib/tws/positions.ts` (206–237 options and guard, 351, 387, 435, 487).
  - `lib/tws/types.ts:98-102`.
  - `lib/tws/snapshot.ts:76-115`: the gate at the start and before each batch write; `tickPriorityFor` is unchanged.
  - `lib/tws/streaming.ts:285-296`.
  - `lib/ibkr/refresh.ts`: 58–69, `writeIbkrHoldings` 114–236, `fetchAndStoreQuotes` 361–470.
  - `lib/hooks/useStreamingQuotes.ts:10,137`.
  - `lib/tws/auto-refresh.ts:95-100`.
  - `app/api/tws/auto-refresh/route.ts:36`.
  - `app/dashboard/components/TwsStatus.tsx:428,686`.
- Test:
  - `tests/calendar/live-write-gate.test.ts`;
  - extend `tests/tws/closed-market-day-writers.test.ts`, which already stubs `syncPortfolio`, `snapshotToDb` and `saveStreamingSnapshot` for the closed-day case: mirror each closed-day case with a rollover case;
  - extend `tests/ibkr/refresh-closed-market-day.test.ts` and `tests/ibkr/fetch-quotes.test.ts` the same way for `writeIbkrHoldings` and `fetchAndStoreQuotes`;
  - extend `tests/tws/snapshot.test.ts` for `fetchSnapshotPrices`.

**Interfaces:**
- Consumes: `TRADE_DATE_ROLLOVER_ET` (Task 1), `isMarketClosed`, `todayET`, `nowET`.
- Produces:
  - `type LiveWriteSkipReason = "market_closed" | "after_trade_date_rollover"`.
  - `liveWriteSkipReason(asOfDate: string, now: Date): LiveWriteSkipReason | null`:
    - `"market_closed"` when `isMarketClosed(asOfDate)`;
    - `"after_trade_date_rollover"` when `asOfDate === todayET(now)` and `nowET(now) >= TRADE_DATE_ROLLOVER_ET`;
    - otherwise null.
  - Each writer takes `clock?: () => Date` (default `() => new Date()`) and calls the gate at its start and again right before its write transaction (D7).
  - `liveWriteSkipMessage(reason, where: "sync" | "save" | "webapi", asOfDate: string): string`.
    - `market_closed` returns today's strings byte-identical:
      - sync: "Market closed today: positions read, nothing dated today stored"
      - save: "Market closed today: nothing dated today stored"
      - webapi: `IBKR Web API refresh: market closed on ${asOfDate}; positions read, nothing dated that day stored`
    - `after_trade_date_rollover` returns:
      - sync: "After 8 PM Eastern: positions read, nothing dated today stored (overnight trades count toward the next trade date)"
      - save: "After 8 PM Eastern: nothing dated today stored (overnight trades count toward the next trade date)"
      - webapi: `IBKR Web API refresh: after 8 PM Eastern on ${asOfDate}; positions read, nothing dated that day stored`

Fixed instants for tests: `new Date("2026-12-08T02:30:00Z")` is Mon 2026-12-07 21:30 EST; `T00:59:00Z` is 19:59 EST.

- [ ] **Step 1: Write the failing tests.**
  - **Gate:**
    - 21:30 with asOfDate `2026-12-07` gives the rollover reason;
    - 19:59 gives null;
    - 20:00 gives the rollover reason;
    - asOfDate `2026-12-04` at that same 21:30 gives null (Review Focus 5);
    - Saturday gives `"market_closed"`;
    - Sunday 2026-12-06 18:30 gives `"market_closed"`.
  - **Message:** the three `market_closed` strings are byte-equal to the strings above.
  - **Writers**, each starting from tables that already hold a statement-sourced holdings row and an FX row for `2026-12-07`:
    - At 21:30, `syncPortfolio`, `fetchSnapshotPrices`, `saveStreamingSnapshot`, `writeIbkrHoldings` and `fetchAndStoreQuotes` each write zero `holdings`, `prices` and `monthly_snapshots` rows dated `2026-12-07`.
    - The pre-existing rows are byte-identical afterwards.
    - Security metadata and `security_quotes` still update.
    - The returned `skippedReason` is `"after_trade_date_rollover"`.
    - At 15:00 the same calls write as today.
  - **Crossing (Review Focus 5):** a `clock` that returns 19:59 on its first call and 20:01 on later calls makes `syncPortfolio` and `fetchSnapshotPrices` write nothing dated.
- [ ] **Step 2: Run them and confirm they fail.**
- [ ] **Step 3: Implement the gate and the message module.** Then thread `clock` through the writers: replace each `isMarketClosed(today)` guard with the gate, keeping exactly what each closed-day branch skips, and add the second check before each write transaction. Point the UI and route consumers at `liveWriteSkipMessage`.
- [ ] **Step 4: Run the tests and the type check; confirm they pass.**

Run `PATH=/opt/homebrew/opt/node@24/bin:$PATH npx vitest run tests/calendar tests/tws tests/ibkr tests/dashboard`, then `npx tsc --noEmit`.
- [ ] **Step 5: Commit.**

---

### Task 6: Rules, decision record, full verification, sandbox check

Depends on Tasks 2–5.

**Files:**
- Modify:
  - `docs/DECISIONS.md`: one 2026-11-27 entry with D1–D9, the IBKR source and the Codex review outcome.
  - `CLAUDE.md`, Dates & time section, beside "No live row is dated on a closed market day":
    - an IBKR US-stock fill's trade date is `tradeDateOfExecution`, the source key keeps the clock date, and every Trades row carries the execution-time note;
    - no live row is written after the 20:00 rollover (`liveWriteSkipReason`, checked again before the write).
  - `docs/reference/data-integrity.md`: a short section.
  - `docs/plans/TODO.md`: the Task 7 checks as open items.

- [ ] **Step 1: Write the doc changes**, direction-only, with no counts, dates of real fills or figures.
- [ ] **Step 2: Run the full suite and the shared verification.**

Run `PATH=/opt/homebrew/opt/node@24/bin:$PATH npx vitest run`, then `bash scripts/verify.sh full --base main`. Expected: all pass. Report the test count.
- [ ] **Step 3: Run the build.**

Run `PATH=/opt/homebrew/opt/node@24/bin:$PATH npx next build`. Seat a migrated database copy in the worktree's `data/` first (CLAUDE.md "Dev Server Gotchas").
- [ ] **Step 4: Sandbox browser check (R11).** Use `npm run sandbox` + `npm run smoke` (own database copy, own port, `browser` lock).
  - Drop a SYNTHETIC IBKR statement (written to the scratchpad, never committed) into Import with one Mon 22:30 USD stock fill.
  - Confirm the preview shows trade date Tuesday.
  - Commit the import; confirm the Accounts transaction list and the Tax Lots page show Tuesday.
  - Undo the batch.
  - Screenshot each step.
- [ ] **Step 5: Privacy scan of the whole branch diff (`git diff main...HEAD`), then commit.**

---

### Task 7: Live steps (owner-gated; agents do not run these)

Each step needs the owner's own go-ahead in chat.

1. **Deploy** Tasks 1–6 through `npm run deploy` before Sun 2026-12-06 18:00 Eastern.
2. **Repair history** (recipe of 2026-11-16):
   1. Build the manifest from the original IBKR statements (`~/Desktop/Trading - Local/`). Keep it under gitignored `data/repair-configs/`.
   2. Dry run on live, read-only.
   3. `npm run backup -- --purpose ibkr-trade-date-repair`.
   4. VACUUM copy, then `REPAIR_DB_PATH=<copy> … --apply`.
   5. On the copy, run `scripts/recompute-tax-lots-v2.ts` as a rehearsal.
   6. Quit the app; apply on live; recompute with `--apply --live`.

   **Acceptance (R10):**
   - Every change is explained by its statement row, and `unexplained` is reviewed by the owner. The dry run's `--list` prints the ids behind each count (final review M1).
   - The count of `ibkr:trade:` rows in batches the manifest does not name is zero, or each listed batch is explained (final review M2).
   - The rehearsal summary by sale year shows only the expected moves: holding-period flips, wash-sale flags and month-crossers listed.
   - The lot integrity scan has no new critical finding at any statement anchor.
   - `scripts/reconcile-tax-report-vs-broker.ts` run per year shows fewer UNMATCHED/EXTRA pairs, never more.
   - The filing-ready marker stays blocked until the owner re-runs `--stamp`.

   Counts go to `docs/private/` only.
3. **Mon 2026-12-07 after 20:30 Eastern:**
   - A sync logs `after_trade_date_rollover` and writes nothing dated today.
   - Today's stored TWS prices equal the official 16:00 close.
   - Read the close tick at 20:30 and 22:00 against the official close, to decide whether Step 3 may write close ticks after 20:00 (D6 follow-up).
4. **First December IBKR statement (early January 2027):**
   - `WhenGenerated` is Eastern.
   - Evening fills appear in the statement that contains their trade date.
   - The import shows zero lot drift at the month-end anchor.
   - The Trades Asset Category label for stocks is exactly "Stocks" (final review M4: the parser rolls only that exact label).
