# Architectural Decisions

Record of WHY architectural choices were made. Consult before making structural changes.
Add new entries at the bottom.

---

- **PDF parsing via Claude API, not OCR** — Vanguard PDFs are image-heavy. The Anthropic SDK sends PDF pages to Claude for structured extraction. More accurate than tesseract/pdftotext and worth the API cost (~$0.50-0.80 per statement with Opus 4.7).

- **SQLite over Postgres** — Local-first, single-user app. No need for a database server. WAL mode handles concurrent reads during imports.

- **OCC format for option symbols** — Bare tickers like "INTC" collide with the underlying stock in `securities` UNIQUE(symbol) constraint. Always use full OCC format (e.g., `INTC  260320P00045000`). Three-layer fix: (1) `ensureOCCSymbol()` in parser auto-converts, (2) `upsertSecurity()` type conflict guard, (3) `buildOCCSymbol()` utility. Pattern: underlying padded to 6 chars + YYMMDD + C/P + strike*1000 padded to 8 digits. This was a painful bug — do not revert.

- **Bond par adjustment in two places** — Both market value AND cost basis need /100 for bonds. Fixed wrong multiple times. Canonical logic is in `adjustedMarketValueSQL()` in `lib/valuation.ts`.

- **Deterministic source_key for idempotent imports** — Every record gets a hash-based key so re-importing the same file is a no-op. Do not change the hashing logic without understanding the dedup implications.

- **Thematic factor exposure — separate table, query-time inheritance** — `security_factors` is standalone (not bolted onto `securities`) because factors are opinionated macro assessments, not security identity. Options inherit factors at query time via `LEFT JOIN securities u ON u.symbol = s.underlying_symbol` + `COALESCE(sf.col, sf_u.col)`. Constants/labels/colors shared from `lib/factors.ts`. Auto-classify uses Sonnet 4 with training examples.

- **Sampling strategy per API call** — (1) Chat: Opus 4.7 + adaptive thinking (temperature locked at 1.0, `effort: high`); (2) PDF extraction: Opus 4.7 + temperature 0 (determinism for structured JSON); (3) Factor classification: Sonnet 4 + temperature 0.2 (categorization with training examples). When thinking is enabled, the API requires temperature=1.0.

- **TWS singleton on globalThis** — Module-level `let` variables reset on Turbopack HMR reload, orphaning TCP sockets. `lib/tws/client.ts` stores all TWS state on `globalThis.__tws_*` properties.

- **Single dev server rule** — NEVER run two `next dev` processes against the same project directory. Turbopack's persistent cache is single-writer; concurrent writes corrupt SST files. `.claude/launch.json` is pinned to port 3099 (same as launcher) so only one server runs.

- **Transaction type casing** — All parsers output UPPERCASE (BUY, SELL, DIVIDEND, BUY_TO_OPEN, SELL_TO_CLOSE, etc.). Tax lot compute engine uses `LOWER(type) IN (...)` for case-insensitive matching across sources.

- **Streaming for PDF API** — `client.messages.stream()` + `stream.finalMessage()` avoids 10-min timeout on large PDFs.

- **`serverExternalPackages`** — better-sqlite3 excluded from Next.js bundling (native addon).

- **`import.meta.url` in migrate.ts** — Not `__dirname`, for ESM compat with Vitest.

- **Date formatting in SSR** — Never use `toLocaleString()`/`toLocaleDateString()` in Next.js server components (hydration mismatch); use manual formatting.

- **IBKR CSV format change (2026)** — Newer exports prepend account ID line before `Statement,Header,...` row. Parser handles both formats.

- **PDF document input** — Only supported on Sonnet/Opus, NOT Haiku (returns 404). Can't cheaply downgrade PDF parsing.

- **Vanguard PDF holdings retry** — `parseVanguardPdf()` checks if first extraction covers < 80% of `total_value`; if so, makes a second focused `callClaudeForHoldingsOnly()` call ignoring transaction pages.

- **Claude API code fences** — Always strip ` ```json ``` ` wrappers from Claude API responses before JSON.parse.

- **Tax lot compute null safety** — VMFXX money market reinvestments have null `price_per_share`/`quantity`. Compute engine filters with `AND price_per_share IS NOT NULL AND quantity IS NOT NULL`.

- **Agentic chat architecture** — Hybrid static context (~2,500 tokens) + 14 dynamic DB tools. Agentic loop: stream -> detect `stop_reason: "tool_use"` -> execute server-side -> append full `finalMessage.content` (including thinking blocks) -> re-stream. Max 8 iterations. Prompt caching reduces cost across loop iterations.

- **Earnings transcript pipeline** — Layered sources: EDGAR 8-K (free, always-on) -> Motley Fool scraping (free, on-demand) -> API Ninjas (optional paid). Seeking Alpha blocks server-side fetches (Cloudflare 403). API Ninjas earnings endpoint is Premium-only ($39+/mo).

- **Desktop launcher** — `scripts/launch-dashboard.sh` (lifecycle manager) + `scripts/VanguardDashboard.applescript` (stay-open app). Port 3099. AppleScript's `do shell script` has minimal PATH — must `export PATH="/opt/homebrew/bin:$PATH"`. Stay-open applet uses idle polling (not blocking `on run`) to avoid beach ball.

- **IBKR option parsing** — Descriptions like "AAPL 21MAR25 150.0 C" -> OCC symbols "AAPL  250321C00150000". Helper: `parseIBKROptionSymbol()`.

- **Tax lot filtering** — Year picker (pill buttons) + account picker. Uses URL searchParams for server-side filtering. Generic `FilterPills` component in `YearSelector.tsx`.

- **Options support** — `adjustedMarketValueSQL()` handles bonds (/100) AND options (*multiplier) in one function. Queries use `COALESCE(s.multiplier, 1)` since explicit INSERT NULL bypasses schema DEFAULT.

- **Chat markdown rendering** — `react-markdown` + `remark-gfm` in `MarkdownMessage.tsx`. Custom component map styled with Tailwind v4 tokens. Only applied to assistant messages.

- **TWR compute engine** — Chain-linked Modified Dietz method. Uses IBKR-provided `monthly_snapshots.twr` when non-null (stored as percentage, divide by 100). Cash flow day-weighting: `W_i = days_remaining / days_in_month`. Annualization threshold: 30 days minimum.

- **Calendar: FRED dates, not Claude dates** — Macro event dates come from FRED `releases/dates` API (authoritative — sourced from BLS, Census, Fed, ISM). Claude only provides enrichment (descriptions, consensus estimates, impact ratings). This was changed mid-build after Claude hallucinated NFP on a Saturday. Government shutdowns can shift release dates, so static JSON calendars go stale — FRED fetches live. 19 tracked FRED release IDs in `TRACKED_RELEASES` constant.

- **Calendar: WSH via raw IBApi** — IBApiNext has no WSH wrappers. Access via `(ibApiNext as any).api`. WSH JSON format is undocumented — `raw_json` column preserves responses for parser iteration. Dividends/ex-dividends filtered out (user preference — too noisy).

- **Calendar: Sonnet for enrichment, not Opus** — Macro event enrichment uses Sonnet 4.7 (structured JSON extraction, not deep reasoning). Briefing generation also uses Sonnet (analysis is substantive but doesn't need Opus-level reasoning). Saves ~5x cost vs. Opus per calendar sync.

- **FOMC dates: hardcoded, not API** — The Fed publishes the FOMC schedule a year in advance (8 meetings). FRED doesn't have a clean single release_id for FOMC meetings — it publishes multiple releases (statement, minutes, projections) around each meeting. Hardcoded approach is 20 lines, zero API calls, zero failure modes. Update once a year. Source: federalreserve.gov/monetarypolicy/fomccalendars.htm.

- **Vital Knowledge via IMAP, not API** — VK newsletters arrive via email. `imapflow` connects to Gmail IMAP, searches for `updates@vitalknowledge.net`, strips HTML, truncates to 8K chars total. Ported from Stock Contest (identical code). Integrated into briefing prompt — if VK context exists, Claude gets market commentary alongside event data. Graceful degradation: returns "" on any failure.

- **Email briefing: inline styles, not CSS** — Email clients (Gmail, Outlook, Apple Mail) strip `<style>` blocks and ignore CSS classes. All styling in `briefing-html.ts` uses inline `style=""` attributes. Midnight Portfolio theme colors translate directly to hex values. Simple markdown-to-HTML converter handles the subset Claude produces (##, **, -, paragraphs) without adding a dependency like `marked`.

- **Overview chart: daily overrides monthly on merge** — `CombinedPortfolioChart` merges monthly snapshots with daily valuations by date key. Daily data overwrites monthly on the same date (more granular/recent). Monthly fills gaps for older dates. Simpler than `EquityCurveChart`'s shape-preserving normalization because the stacked-area chart uses absolute values per account, not proportional adjustment.

- **Source URL extraction: raw_text > raw_html for Substack** — `extractSourceUrl()` checks `raw_html` first (view-in-browser regex), then falls back to `raw_text` for the Substack "View this post on the web at {URL}" pattern. This was the root cause of most missing URLs — Substack emails don't always include "View in browser" in their HTML, but always include the clean URL in the plaintext body. Ghost newsletters use `/r/{hash}` redirect links (3rd occurrence = article title). Bloomberg uses "Read in browser" (not "View in browser"). Source profiles documented in memory for future reference.

- **Manual digest email with mode parameter** — `POST /api/digest/email` accepts `mode: "today" | "since_last" | "since_date"` + `sinceDate` for flexible date ranges. Default (no mode) = last 24h for backward compatibility with launchd cron. `last_digest_sent_at` and `last_briefing_sent_at` tracked in `settings` table for "since last" mode. UI panel in Feeds tab supports both daily digest and weekly briefing to arbitrary recipients.

- **Launchd retry script** — `scripts/send-daily-digest.sh` replaces raw curl in the daily digest launchd plist. Retries 3 times with 2-minute delays in case the Electron app is still starting. `DigestCatchup.tsx` shows a banner on weekday app startup if today's digest wasn't sent.

- **Holistic redesign 2026-04-29 → 2026-04-30 (Phases 0-8)** — Two-axis shift: (1) IA collapse 9 desktop tabs → 6 (cut Overview/Holdings/Calendar from top nav; absorbed into Today + Accounts; old routes kept as 5-line redirect stubs to cover external bookmarks like the iPhone home-screen shortcut). (2) Visual rebrand: Sage & Linen light explored then pivoted to Amber (Bloomberg-light) to unify with the existing Bloomberg-pro dark mode. Strip headers replace Hero cards. Card chrome is shadow-only (`border: 0` in light mode; dark keeps hairlines). IBM Plex Sans + Mono replace Geist; Instrument Serif removed entirely in Phase 8. Header bell unified to `<NotificationBell>` (fired alerts + pending newsletter levels). Cmd+K repurposed from global search → ticker-jump. Notes promoted to first-class mobile slot + ambient overlay (`Cmd+;`) accessible from any tab. Persistent chat right-rail at ≥1280px. Phase 1-3.5 supervised; Phase 4-8 autonomous with one commit per phase as the rollback unit. Plan: `~/.claude/plans/redesign-rollout-handoff.md`. Topic file: `memory/project_holistic_redesign.md`. Why now: 9-tab IA was bumping into "everything is a maintenance tab" — Today is the daily landing and absorbing Overview blocks made the user's mental model match the app's chrome.

- **Claude × Codex autonomous pairing session (2026-08-28)** — decisions made jointly on the QA-fixer review round:
  - Earnings slot floors keyed on the resolved BMO/AMC slot, never the stored `release_time` — release_time is frequently the call time for AMC names, and slot is the only thing knowable ahead of the wire.
  - Bogey `COALESCE`-preserve semantics scoped to newsletter re-scans only — manual entry and PDF upload keep full overwrite so a user correction can still clear a field.
  - Beta publish gate at r² ≥ 0.10 / ≥30 pairs DELETES the cached row rather than storing a marker — `security_betas.beta` is NOT NULL, so every consumer already treats a missing row as "no beta".
  - Narrative cache gets a read-only drift check via an input fingerprint, never an auto-regenerate on GET — regeneration costs a paid model call and must stay an explicit user action.
  - Cash-deploy equity-sleeve gap basis excludes non-equity buckets against an equity-only benchmark, rather than showing an uncloseable gap the user can never fill.
  - Recap SSE streaming deferred in full rather than patched with a client-only timeout — a partial fix would only mask the same failure mode elsewhere.
  - Deploy (Electron rebuild + push) stays a gated decision made after packaged-app E2E, not an automatic step on green tests.

- **Closed-position reconciliation covers statement books and options (2026-08-30)** — Landing the nightly fix that keys the Accounts tables on the per-(account, security) latest row exposed that the old per-account `MAX(as_of_date)` had been the de-facto closed-position filter for every asset class the snapshot-diff reconciler skipped: two mutual funds fully sold in May and eight options closed during August (Plaid drops them the day they close; the sell arrives with the statement weeks later) all resurrected. Rule now: (1) a statement is a complete book — anything absent from the latest statement-sourced snapshot is tombstoned at that date, any type, shrink-guarded statement-vs-prior-statement (never vs Plaid, whose books carry no bonds/funds); (2) equities as before; (3) options only when the latest live snapshot proves the source reports options at all (≥1 option row), per-class shrink guard. Bonds/funds are never live-snapshot-reconciled. Rehearsed on a DB copy before landing: exactly the 2 funds + 8 options. Rejected: landing the per-pair fix alone (visible phantom value on Accounts), and reverting to per-account MAX (drops every statement-only Treasury).
- **Own-origin `target="_blank"` in Electron opens an in-session child window (2026-08-30)** — External http/https/mailto → system browser; the app's own loopback origin → `{action:"allow"}` (child window shares the session partition, so Plaid Link works); everything else denied. Shipping an own-origin URL to Safari stranded it outside the session; denying it made Settings → Reconnect a dead click.
- **Holdings latest-keying unified (2026-08-30)** — Every read site keys "latest holdings" per (account, security) via `latestHoldingsPredicate`; the per-account and global `MAX(as_of_date)` shapes are retired (a per-occurrence static guard test enforces this). Quantity semantics were preserved per site (`> 0` stays via `includeShorts: false`), except: sites with NO quantity filter gained `!= 0` (reconciler tombstones must never surface as live positions), and chat shorts became opt-in (`getHoldingsForChat({ includeShorts })`, only the IBKR trading context passes true, with fully-gross weight math). Cash-equivalent rows carry per the Accounts precedent (the reconciler deliberately never tombstones them). Strategy detection partitions legs per account — cross-account covered calls are impossible. Rejected: keeping per-account keying anywhere (drops statement-only Treasuries/funds), and a whole-file guard allowlist (a future bad query in an allowlisted file must still fail).

- **Tombstone model: derived layer, origin-suffixed, directionally supersedable, coarsely fail-closed (2026-08-31)** — `docs/superpowers/specs/2026-08-30-reconciler-hardening-design.md` (rev 4, three Codex review rounds). A `recon:closed-equity:` row is a DERIVED fact with recorded provenance, never authority: it is justified only while a real (non-recon) holdings row exists at the same (account, `as_of_date`) — true by construction at mint time, since its date IS its reference snapshot's date. Losing that same-date evidence makes it an orphan, removed by `removeOrphanedReconTombstones` — never by a wholesale rebuild, which would silently re-land tombstones on *current* reference dates and move historical close dates in valuations and tax realization. Every new tombstone carries an ORIGIN SUFFIX recording which pass minted it (`:stmt` statement-pass, `:live` equity/option live-pass; legacy unsuffixed rows are treated as statement-grade, conservative) — supersession is DIRECTIONAL: a statement writer (import commit, recovery restore) may overwrite any tombstone, a live writer (Plaid) may overwrite only its own `:live` tombstones, because a live sync can never re-derive statement-grade closure evidence it would otherwise mask. Batch ownership is cleanup hygiene, not provenance: an import stamps `import_batch_id` on tombstones it mints, scoped to the accounts it actually imported (from `parsed.holdings`, never a wider set) — so `undoImport`/`restoreImportBatch` can remove owned tombstones, orphan-clean, and re-reconcile in ONE outer transaction; a rebuild failure refuses the whole undo rather than leaving a half-consistent book. Tax-generation invalidation is deliberately COARSE: any mutation that *could* change `computeTaxLots`' `RECONCILE_CLOSE` synthesis (tombstone mint/orphan-cleanup, same-date or newer-date live supersession, a price write at-or-before a tombstoned security's zero date, undo/restore of holdings or those prices) bumps the fail-closed generation counter, accepting documented over-bumps (e.g. up to three independent triggers firing in one live-writer transaction) in exchange for never under-bumping — a precision "dependency signature" was considered and rejected as unwarranted complexity for a counter that costs one re-run of the acceptance script when wrong. Rejected alternatives: prefix-only (non-suffixed) tombstones (loses the directional-supersession signal), wholesale tombstone rebuild on every reconcile run (moves history), and per-mutation fine-grained invalidation (the coarse doctrine already matches how the rest of the tax-generation system behaves).


- **QA ledger status flips need an explicit verdict; nightly probes need a wall-clock cap (2026-09-02)** — The deep-sweep skill's "not re-reported by the zone agent ⇒ fixed" rule flipped 14 entries on 2026-08-31 with no fix commit; re-verification the next day found 10 still broken. Absence is not evidence: every zone agent now receives a re-verify list (open ids + match-and-hold ids + `fixed`-without-`fix_commit` suspects) and returns `still_broken` / `gone` / `could_not_check` per id; only `gone` flips, and a flip records a verification note, never a fabricated commit. Same session: the chain's model probe (`claude -p "ok"`) is a full session with hooks and skills, and a talkative model turned it into a 6.5-hour session-start run — probes now run under a 180s `perl alarm` cap with `--tools ""` and an un-taskable prompt (`--bare` was rejected: it drops the OAuth login). The fixer's anti-strand guard opens PRs for un-PR'd `qa-deep-fixes-*` branches so sweep output can no longer strand invisibly.
- **Live print v2 plan-round rulings: vendor EPS in its own column; v1 document pair stands (2026-09-02, late evening)** — Both slice plans went through one Codex round each (A: 19 findings, B: 18) and two design-level disputes were put to the user. (1) Slice A stores the Finnhub EPS consensus in `earnings_bogeys.eps_consensus_vendor` and leaves `eps_consensus` NULL on the `'finnhub'` row instead of adding the spec's `eps_consensus_basis` column, because `compileContracts` (`lib/print-watch/contracts.ts`, a slice B/F file) takes the first non-null `eps_consensus` and the spec rules that A and B share no file; the "Finnhub EPS never fills the adjusted-EPS bogey" ruling therefore holds by construction, and every surface that renders the vendor figure labels it "vendor, basis unspecified". The no-shared-file rule was not relaxed. (2) Slice B keeps v1's independence rule — a Dow Jones stitched text and an EDGAR exhibit of the same release remain two independent documents that may green together (the measured v1 pair and the basis for single-source callouts); byte-identical deliveries already collapse to one document under B's content identity, and reconciler correlation groups are deferred.
- **Pre-first-resolvable-anchor daily rows are an engine boundary, not bad data (2026-09-02)** — Root-causing the equity-curve base-day finding: `daily-valuation.ts` attaches cash by stepping forward from each monthly anchor and skips anchors with no priced daily row in tolerance, so daily rows before the first resolvable anchor keep Phase 1's `cash_balance = 0`. The display floor (start the curve at the first anchor) ships via the fixer; the durable fix is a backward step from the first resolvable anchor, tracked in TODO. No row repair — the engine regenerates these rows on every recompute, so a repair would be overwritten.
- **Live print v2 slice A — armed coverage, cloud parity, the merge and prepare registries (2026-09-03)** — Slice A of `docs/superpowers/specs/2026-09-02-live-print-v2-design.md` (rev 4) built on branch `live-print-v2-a` as twelve SDD tasks, each with its own review round. The shape it settles: **arming an earnings worksheet is the coverage signal**, so an armed event now gets everywhere a held name's event is covered — on the Mac and in the Cloudflare Worker fallback — and arming starts the preparation a held name gets for free. The rulings worth keeping:
  - **Vendor EPS stays in its own column; no basis column (D1, user-ruled).** The Finnhub EPS consensus is written to `earnings_bogeys.eps_consensus_vendor`, and `eps_consensus` stays NULL on the `'finnhub'` row. `compileContracts` (`lib/print-watch/contracts.ts`, a slice B/F file) fills the adjusted-EPS expected value from the first non-null `eps_consensus` by rowid, and the design rules that A and B share no file — so the standing ruling "Finnhub EPS never fills the adjusted-EPS bogey" holds *by construction* instead of by a filter someone can later remove. The spec's `eps_consensus_basis` column was NOT added: a non-null `eps_consensus_vendor` IS the label condition, and every surface that renders the figure labels it "vendor, basis unspecified". Vendor REVENUE is deliberately NOT quarantined the same way — spec §2 rules that the Finnhub revenue consensus IS the revenue bogey, so it lands in `revenue_consensus_usd` like any other source. The `finnhub` bogey row is engine-owned: a withdrawn or foreign-listing-echoed vendor estimate deletes the row rather than leaving a stale figure feeding the revenue bogey.
  - **The Mac never writes KV (D2).** The armed-events delta reaches the cloud through a new `POST /internal/armed-events` on the Worker — the same shape as every existing Mac↔Worker marker (`WORKER_MARKER_URL` + `X-Cron-Secret`) — and the Worker does the read-compare-write on KV key `armed-events`. The generation guard therefore lives Worker-side, and a strictly-greater rule makes a replayed or out-of-order POST a reported no-op. A read-only `GET /internal/armed-events` twin exists purely so the sandbox end-to-end and the post-deploy check can see the generation that stands; it writes nothing.
  - **`armed` is a display status, never an event decision (D3, D3b/R10).** `SymbolStatus` gained `armed` with precedence `held` > `watchlist` > `armed` > `neither`, and it renders as a chip on the Today Earnings Hub, the earnings cockpit rows (R10 — an armed-only row would otherwise have read "watch", a false statement), the digest reporters block and its Worker mirror. Every *decision* about a specific print goes through `coveredForEvents` / `isEventArmed` instead. A repo guard test (`tests/repo/symbol-status-consumers.test.ts`) classifies every call site of the six helpers by effect and fails the suite on an unclassified one, on a stale entry, and on any selection-covered file that compares a status to `"armed"`.
  - **Cluster-aware armed coverage (R11).** Two calendar rows can describe one print (the same symbol on the same date from two vendors). The sweep's dedupe and the cockpit's dedupe pick *different* twins, so arming the row the user can see would otherwise fail to cover the row the engine acts on — "armed but nothing happened", the exact failure this slice exists to remove. `coveredForEvents` therefore treats an event as armed-covered when it, or any unsuperseded earnings twin sharing its `(UPPER(symbol), event_date)`, carries a flag. `isEventArmed` and `getArmedEventIds` keep their exact per-event meaning; the widening lives only in the coverage helper.
  - **Outbox durability: write in-transaction, skip no-ops, reconcile on the sweep tick, cap the post-commit wait (D8, D10, R8, R9).** Every mutation that changes the armed projection appends one `cloud_outbox` row inside its own IMMEDIATE transaction, so the row and the state it describes commit together and the generation is allocated under the write lock. An identical projection writes nothing and reports the generation that already stands (D10), which is what lets the sweep re-derive cheaply: **every earnings sweep tick re-writes the projection before draining** (R8), turning any missed un-arm path — or a state that predates the outbox entirely — into a self-heal within one tick rather than a permanent divergence. The drain sends unsent rows in generation order and stops at the first failure, so the Worker never sees N+1 before N. Mutating routes attempt an immediate push but the WHOLE wait is capped at two seconds (R9): the chained drain races a timer and, when the timer wins, keeps running in the background while the user's request returns. Never make a user wait on the cloud.
  - **Tombstone retention is two rules, OR'd (D7).** A removal is carried in every later payload while the event is still recent (event date within two ET days) **or** while the removal itself is younger than 48 hours. The nightly snapshot always lands inside that window, so a removal can never be dropped from the delta before a snapshot that omits the event exists. A tombstone is a statement that an event is NOT armed — the Worker never adds one to its armed set.
  - **A date correction carries the whole state, on every hand-back path (R12, R12b, R15, R16, R17).** `mergeEarningsEventState` folds a donor event's flags, prepare steps, scan-ledger rows, bogeys and email/skip audit into the surviving event, inside the caller's transaction and before the donor row is deleted (everything cascades). It runs on the user correction path, the automatic date reconciler, **and both delete-with-hand-back paths** (R12 the suppress-delete of a sync row, R12b the manual-row delete) — the arm must follow the print, or an arm dies with a row whose print survives. Three sub-rulings: the **preview plausibility gate applies on every merge path including the correction path** (R15) — a preview is a promise about one specific print, and dragging a stale one onto a print it could not have covered both fabricates history and blocks the genuine preview forever; the accepted cost is that a stale preview's audit row dies with its donor, while the email itself is still in the mailbox. The **destructive bogey-collision rule stands on the automatic reconcile path too** (R16): content is unioned newer-then-older so a figure only one side published survives, provenance follows the newer row only, and the sole loss is a value the newer row contradicts. And because that rule writes an explicit column list and then deletes the donor, a bogey column missing from the list would be destroyed silently — so a repo guard test (`tests/repo/bogey-merge-columns.test.ts`) pins the two lists plus the structural columns against the live schema exactly (R17). Single-sourcing those lists with the mutation module's own content list is deliberately deferred to slice F.
  - **Prepare steps: a claim ledger with a deadline (D6, R13, R14, R19).** Arming enqueues one row per registered step in `earnings_prepare_steps`; the route kicks a pass without awaiting it and the sweep tick is the durable path, re-reconciling missing rows and re-running everything runnable. Work is claimed by compare-and-set on a fresh token and finalised by CAS on that same token, so a timed-out worker's outcome can never land on top of its successor's. Three additions came out of review: every invocation carries a **four-minute deadline** and an **additive `signal: AbortSignal` on `PrepareStepContext`** (R13) — deliberately inside the five-minute stale-claim window so the owner always finalises before any takeover could occur, with step authors contracted to check the signal between units of work and keep side effects idempotent upserts; the **attempt cap gates takeovers, not just retries** (R14), because a row stuck `claimed` by a dead worker was otherwise re-claimed forever with its side effect re-invoked each tick; and a step must **verify its own post-condition rather than trust a call that returned** (R19) — the intel orchestrator is best-effort by contract and never throws, so the step reads the row it should have written and reports `pending` when there is none. `pending` is a precondition failure, not an attempt: it costs nothing and retries next tick. Fingerprints are checked BEFORE the cap so that drift always revives a spent row — the alternative made a step that failed five ticks terminal forever even after its inputs changed.
  - **The newsletter rescan is resumable and never re-buys work (R20, R21, R22).** The global bogey scan walks unscanned articles once and stamps a per-article marker; an event armed afterwards would never see those numbers, so the rescan re-reads a bounded recent window for ONE armed event through a pure per-event path that never touches the global marker. Every (event, article, extractor version) attempt is a ledger row claimed BEFORE the model call, so a crash leaves a stale claim the next tick takes over instead of an invisible gap, capped by attempts. Three rulings shape the cost: a pair the global scan already extracted for this event is **banked from the existing bogey row with no model call** (R20); newsletter bogeys are read back **ordered by the article's issue date** with the upload stamp as fallback, so a preview block that shows only the first few rows shows the newest issues, not the oldest (R21); and each pass has a **soft budget** — a bounded number of model calls and a wall-clock limit both strictly inside the runner's hard deadline — after which it returns `pending` and resumes next tick, because a hard-deadline `failed` costs an attempt and, repeated, would retire the step (R22).
  - **Snapshot v11 and the Worker resolver.** The nightly snapshot reads everything in one transaction and records `armedGeneration` (the outbox maximum observed at that read — a watermark, not a count) alongside `armedEvents` and the per-bogey vendor EPS. The Worker's `effectiveCalendarEvents` starts from the snapshot's calendar rows, applies the armed projection, and applies the KV delta only when its generation is strictly greater than the watermark; a delta entry that matches an existing snapshot row overwrites **only the fields the projection genuinely owns**, because blanking the snapshot-only columns would kill the consensus fallback, the reporters table and the enrichment context. A snapshot at v10 or below ignores the delta and degrades to exactly today's held-plus-watchlist behaviour. The push gates were not touched on either side.
  - **Two registries are the whole cross-slice contact surface.** `registerEventMergeHandler` and `registerPrepareStep` are the only things slice B calls; both are reached through one lazily-invoked composition root so no entry point can forget to load a sibling slice's handler, and slice B stubs them through a shim until both slices have merged. Detail: the plan (`docs/superpowers/plans/2026-09-02-live-print-v2-slice-a.md`), the shared contract (`…-registries-contract.md`), and `docs/reference/earnings-pipeline.md` §"Armed coverage + prepare steps".
- **PDF reading pair is WEAK until a pre-registered holdout passes (2026-09-02, live print v2 slice B)** — A PDF release is read two ways (poppler `pdftotext -layout` text, and the PDF itself as a Claude `document` block). Unlike the HTML pair (repA/repB, pilot-measured 98.5–100% on the bake-off), nothing has measured whether these two readings fail independently, so both candidates carry `weak_pair = true` / `pair_note = "pdf-weak"` and a PDF alone renders as verify-only, never green. The gate is registered HERE, before measurement, and only a passing measurement flips the pair: a FROZEN holdout of at least 50 earnings releases as PDFs with at least 500 hand-labelled lines, drawn from the gitignored `tests/fixtures/real/` tree and listed in a manifest committed to that tree before any parse is run; green precision ≥ 99% among cells the pair would have greened, with ZERO catastrophic errors (v1 spec §2: wrong period, basis, sign, unit/scale, superseded version, or failed issuer/period validation). A measurement that fails is recorded here as well, with the error classes, and the pair stays weak.

- **Live print v2 slice B — document identity, the roads, and the 089 cutover (2026-09-03)** — Slice B of `docs/superpowers/specs/2026-09-02-live-print-v2-design.md` (rev 4) built as sixteen SDD tasks with a review round each, a whole-branch review, and a final fix wave. It replaces v1's "one row per road" document table with identity on CONTENT, adds the stored-IR-page road, and migrates the existing sheets. The rulings that deviate from the spec text, or that a later reader would otherwise have to re-derive:
  - **No registry shim (R-B1).** The spec (§10) told slice B to stub `registerEventMergeHandler` / `registerPrepareStep` "if A has not merged yet". A was already merged on B's base commit, so B imports the REAL registries and also does the bootstrap wiring that a separate task would have done. **This supersedes the sentence in the slice A entry above that says "slice B stubs them through a shim"** — no shim was ever built. A cold-process test pins the registration so the import cycle cannot regress into a TDZ error.
  - **`node:https` with a pinned lookup, not an undici Agent (M2).** Spec §4.2 names an undici `Agent` with a custom `connect` for the pasted-URL fetch. Shipped instead: `node:https.request` with the socket's `lookup` pinned to the address the SSRF contract just validated, so a DNS answer cannot change between validation and connect (the actual property the spec wanted), with one `AbortController` budgeting every hop and, since the fix wave, an optional caller signal composed into it. No new dependency, and the seam is a plain function the tests script.
  - **A remapped candidate is archived only when the line already carries THAT READING of the survivor (R-B7, revised to R-B7b).** The spec says a merged duplicate's candidates are "archived … so no line carries two candidates from one content hash". Read literally that also archives evidence a line has nowhere else, turning a real figure into `blank`, so the first ruling (R-B7) archived only the redundant copy. The whole-branch review then found that keying redundancy on the DOCUMENT alone destroys the legitimate repA/repB pair — v1's two readings of one document, which the reconciler has always treated as independent — whenever the merged twin carried both. The rule is therefore one candidate per **(surviving document, representation)**: a same-representation twin is still archived (that IS the false green), the pair survives, and both migration 089 and the event-merge handler decide it through ONE shared pure helper so they cannot drift.
  - **v1's HTML sniff, not the spec's magic-bytes wording (R-B12).** `classifyBytes` calls a buffer HTML when the first non-whitespace character (after a BOM) is `<`, or the first 4KB contains `<table`/`<html`/`<!doctype`. A stricter document-element rule loses the two-reading pair on EDGAR EX-99 exhibits, which are routinely headless fragments — and a fragment read as plain text is capped at `single_source` forever. The fix wave moved the BINARY check (NUL, then control-byte ratio) AHEAD of this sniff, so a blob that merely starts with `<` is no longer read as markup.
  - **Encryption is poppler's verdict, not a byte scan (R-B15).** A `/Encrypt` string in a PDF's bytes is advisory only: permissions-only PDFs (owner password, EMPTY user password) open fine, and refusing them would tell the desk to remove a password that does not exist. The file goes to `pdftotext`, and a genuinely encrypted file is refused by classifying poppler's own error.
  - **The IR baseline is keyed by page URL ALONE.** The `ir_baseline` prepare step records what a company's newsroom already carries at arm time; its fingerprint deliberately excludes `link_must_contain`. Including it would mean a desk edit to the filter mid-window drifts the fingerprint, discards a live baseline and RE-baselines the page — marking tonight's already-posted release "already seen" and blinding the road for the night. A narrowing filter changes what we notice, not what was already there.
  - **The IR lane's refusal budget is per LINK, not per lane.** Three refusals retire one link (with the reason kept on the lane's status line); a bad link can therefore never spend the budget that tonight's real release needs. The lane also reads the page with a scratch seen-set so "0 matching links" — a newsroom that changed shape — is distinguishable from a quiet night.
  - **089 is an EXPLICIT cutover: run the script BEFORE relaunching the app.** `lib/db.ts` runs `runMigrations` at module load, so the packaged app WILL apply 089 by itself on first launch — bypassing the script's gates (no other process holding the file, a fresh integrity-checked backup, bytes-on-disk, and the all-or-nothing invariant check). The order is therefore: quit every writer → backup + integrity check → rehearse on a copy → `--live` → only then rebuild and relaunch. The script additionally refuses while any migration numbered after 089 is still pending, because the runner would apply that one first, against a pre-089 schema. Runbook: `docs/reference/earnings-pipeline.md` §Print-watch.

- **Live print v2 slice C — the effective window, the acquisition scheduler, and "print is live" (2026-09-03)** — Slice C of `docs/superpowers/specs/2026-09-02-live-print-v2-design.md` (rev 4) built on branch `print-v2-slice-c` as nine SDD tasks across four waves, each with its own review round. It gives the print-watch the one `effectiveWindow` definition every consumer reads, a process-global acquisition scheduler with per-host-family token buckets and pass coalescing, and the durable "go" request (migration 090) that backs the panel's "Print is live" and "Extend 30 min" controls. The controller rulings worth keeping:
  - **R-C4 — pooled window, not anchor-ordering.** The effective window pools both terms per spec §4.3 — start = min(release−10m, forced−60m), end = max(release+45m, forced+90m, extension) — rather than clamping a late forced term to the scheduled term's own (narrower) start. The 60-minute forced lookback exists precisely to catch a wire item that printed before the press, whatever the schedule said; a plan-test sub-case that implied clamping was the typo, not the prose or the sample code.
  - **R-C5 — cancel abandoned bodies at the root; the watchdog is a backstop.** A non-2xx response releases its concurrency slot immediately (nothing streams behind those), and `hardened-fetch.ts` now cancels `res.body` on every early-exit path so an abandoned 2xx body frees its slot right away too. The 120-second `MAX_BODY_HOLD_MS` watchdog stays only as a backstop for whatever the root-cause fix doesn't reach — a slot wedge from one abandoned body during a live print is an outage-class bug, not a curiosity.
  - **R-C6 — cutover order is B → 089 `--live` → C → D → rebuild.** The 089 migration script refuses to run while any migration numbered above 089 is pending, so the `--live` cutover must be run from a checkout that has merged slice B only — merging slice C (090) or slice D before the cutover would make the runner apply that migration first, against a pre-089 schema.
  - **R-C7 — C's merge handler registers ahead of B's.** `print_watch_go_requests.print_id` has no `ON DELETE CASCADE` (a go row must never vanish silently), so slice C's event-merge handler is registered BEFORE slice B's — B's donor-print delete would otherwise abort on the foreign key. Mutation-tested: reversing the registration order fails loudly (an FK error) rather than corrupting anything.
  - **R-C8 — a settled pass aborts its own signal.** When an acquisition pass settles, the scheduler aborts that pass's `AbortSignal` so no straggler road is left holding a concurrency slot. Consequently, anything that must outlive the pass — a go press's own delivery and DB writes, the post-commit prepare kick — is deliberately NOT linked to a pass signal, only to its own controller.
  - **R-C9 — default sleep timers are `unref`'d.** The scheduler's default `sleep` seam unrefs its timers so a cadence sleep, a wake wait, or the body-hold watchdog never holds the process open at shutdown. `SchedulerSeams` itself was not widened to carry this — it lives in the default implementation only, at no cost to correctness.
  - **R-C10 — a wake reason is informational only.** Whatever reason woke a pass (`cadence` / `burst` / `go` / `stranded`), the loop always runs a go-dispatcher tick and re-evaluates every print's effective window on ANY wake — so a user's go press remembered behind a `burst` wake is still acted on at once, never swallowed by a less-urgent reason. Reason precedence for logging purposes only is `go > stranded > burst > cadence`.
  - **R-C11 — `runForcedPass(db, printId, signal?)` is the contract.** The optional third parameter is deliberate: a go claim lost mid-acquire (a takeover, or a merge that re-homed the request) must abort the in-flight fan-out pass through the CALLER's own controller, composed with the scheduler's pass signal via `AbortSignal.any` — never the pass signal alone. Caveat carried into the docs: a call that JOINS an already-running coalesced pass cannot cancel that pass this way — its signal reaches only a pass it actually starts.
  - **R-C15 — a press that arms the event at the print minute takes NO IR baseline.** The `ir_baseline` step exists to record what the newsroom already carried *before* the print. Slice C added a press that arms AT the print and enqueues that step in the same transaction that stamps `forced_open_at`, so the step would have recorded tonight's release as history — and every runtime the watcher builds seeds its seen-set from `print_watch_ir_seen`, so the stored-IR-page road would have been blind for the night, silently ("ok — N matching links, 0 new") and across restarts. The step now reads the print row at RUN time and, once `effectiveWindow` has opened, completes as a no-op with a note: `done`, never `failed`, never a marker or a link row. That is slice B's own designed fallback — "no baseline (armed late) — period gate filtering". The guard is `now >= start`, not "contains now": a closed window has had the release on the page for even longer. Rejected: a `baseline_recorded_at < forced_open_at` check on the watcher side (needs a column, and the step-side guard is the honest place).
  - **R-C16 — the go dispatcher reconciles when it finds work it cannot place.** `wakePrintWatch` is in-process, so a press or an extension from another process reaches the lease owner as a ROW and nothing else; the tick's "no runtime here, skip" guard made the "picked up within 2 s" promise true only for prints that owner had already reconciled — an event the press itself armed, or one dated outside ±1 day, waited on the panel's 60-second ensure (only while a Today tab is open) or the 15-minute sweep. The tick now spends ONE `ensurePrintWatch` on takeable work it cannot place, and on a live forced window with no loop behind it, then re-reads. Latched twice: a memo keyed per go row and per print, so work that stays unplaceable never re-sweeps every two seconds, and a re-entrancy flag, because `ensurePrintWatch` ends with its own dispatcher tick.
  - **R-C17 — a disarm after a press ends the forced watch; the user's disarm wins.** The stale-print pass used to skip any print with a live forced window ("the press armed it"). What that earlier finding actually protected against was the ±1-day DATE scope, and slice C already fixes that by re-fetching the forced prints' events through the flag-joined query — so a still-armed forced print never reaches the skip. The only prints it could still catch were the ones whose flag the desk had just REMOVED, i.e. it overrode the disarm and kept polling every road for 90 minutes with no control to stop it. Deleted.
  - **R-C18 — losing the LEASE mid-go requeues the request; it never finalises `done`.** A lost CLAIM means someone else is running this request (write nothing). A lost LEASE means nobody looked: `runForcedPass` throws `WatcherLeaseLost` — including when the lease moves mid-pass — and `runGoRequest` puts the row back to `queued` with its attempts and partial reports intact, so the new owner's dispatcher runs the fan-out. Acquisition itself was never lost (the new owner's cadence loop polls the same window within 10 s), but "DJ: skipped (lease lost)" as the press's final answer is a permanent lie on the card.
  - **R-C19 — a cancellation never charges the IR link's 3-strike budget, and the ROAD'S SIGNAL is what says it was cancelled.** The budget is shared across the page fetch and every link of the road, so three cancelled polls at the print minute would have retired tonight's link permanently ("1 link(s) retired after 3 refusals") with no way back. The lane rethrows a cancellation to its page-level catch, which reports it without charging any link; only a real refusal — a refused ingest, an unreachable link, an unparseable one — spends a strike. The test cannot be the ERROR'S NAME: a cancellation surfaces as two shapes depending on where it lands — the scheduler's `AbortedError` (name `AbortError`) when the fetch was still queued for a host token, and `UrlFetchRefused("… aborted by the caller …")` when it was already in flight, which is the common case on a slow newsroom and the one the finding was written about. `isAbortError(err) || road.signal.aborted` covers both and any future shape, and errs safe: a genuine refusal that coincides with a cancellation costs the link nothing.

## 2026-09-03 — Live print v2 slice D (first-pass read), after Codex round 1
- **Transmission (spec §4.4 data-flow contract):** per read, Anthropic receives facts, verbatim evidence windows, bogey rows (numbers + `guidance_notes` — never `earnings_bogeys.notes`, the desk's free-text note), the event's call note, last-quarter values and the implied move, through the app's existing AI transport (`lib/ai/provider.ts`). Pinned by executed canary tests for the prompt, the R2 snapshot builder and the outbox writer.
- **Validated rows only:** a fact is an `accepted` line with a value that is not contradicted by later non-flash evidence (`isContradictedAccepted`, parity-tested against the panel's `needsReverify`). Flash/agreed/single-source never become facts. Guide ranges are display-only (no delta, verdict `range`).
- **Vendor EPS:** shown as "vendor, basis unspecified"; `delta_pct` null when it is the only consensus (slice A D1 upheld).
- **Callouts:** guidance must name the metric AND the sheet must lack a line; typed bogey association only (key + unit), ambiguity → "no bogey"; semantic key `(doc_sha256, label_norm, unit)` with `read_id`; regeneration upserts; stale proposals superseded, accepted ones never; accept flips state only (not promotion). Label anchoring is an OR: within 240 characters of the snippet, OR named by the guidance text.
- **Identity/concurrency:** the claim recomputes the fingerprint inside its transaction; finalise (callouts + done + supersede) is one immediate transaction; 150 s model deadline; `model_drift` non-retryable; 3 attempts / 60 s backoff; durable 60 s reconcile from registration; the debounce is off under VITEST unless opted in.
- **Merge order:** D before B (FK on prints); donor generating rows superseded; no post-commit hook inside the merge transaction — the reconcile schedules the target.
- **Privacy rendering (controller ruling on Codex #20, dispute recorded):** model prose, labels, `vs_bogey_text` inside `<PrivateText>` per line; bogeys/actuals/deltas are public market data and render like the sheet's actuals.
- **Deploy order (Codex #23):** merge B → 089 cutover from a checkout whose migrations directory stops at 089 → merge C → merge D → rebuild (090/091 apply on launch).
- **Client/server boundary (R-D20):** `lib/print-watch/first-pass-format.ts` holds the read's formatting and prose sanitisation with zero imports; it, `types`, `first-pass-types` and `reconcile` are the ONLY modules a `"use client"` component may import from that directory. Importing `callouts` (node:fs, poppler) or `first-pass-prompt` (node:crypto, AI SDK, queries) from the panel failed `next build`, not a test. `tests/repo/print-watch-import-boundaries.test.ts` pins the list and the dependency-freeness of each allowed module.
- **First automatic read follows the ACCEPT (R-D21):** facts are accepted-only, so the parse-time hook always skips a fresh print on `no_facts`. The accept route re-arms the 5-second debounce after its transaction commits — every successful POST, un-accepts included — and the runner still skips when the sheet ends up empty.
- **Import direction and weight (R-D22):** nothing in `lib/print-watch` imports `lib/digest` — the prompt composes `implied_move` itself from `getIntelForEvents` plus the zero-import `resolveExpectedMove` (the precedence rule is shared, not forked; change both call sites together). The scheduler's default seams import `./read` and `./first-pass-prompt` dynamically, so the watcher no longer loads the AI/email chain at import time.
- **Call-watch validation (R-D36):** a `call_watch` line looks forward ("what to listen for on the call") and may legitimately cite nothing, so cites are OPTIONAL there — an unknown cite is stripped, never fatal — while the numeral gate and the sanitiser apply unchanged. The runner finalises `done` on 0–3 survivors and appends the caveat `no call-watch lines survived validation` when none survive; call-watch alone never fails a read. `read` keeps R-D33's strict rule (≥1 known cite, ≥6 survivors). Evidence: 0 of 11 live attempts ever produced 3 surviving call-watch lines.
- **The attempt cap must not erase the cause (F2):** `error_code` always names the causal failure; the cap is recorded as an `attempt cap reached (N/N): …` prefix on the error text and derived back as `capped`. Terminal-ness is judged from the attempt total plus a null `next_retry_at`, never from a marker code; `'attempt_cap'` stays in the union for old rows and for a generating row ABANDONED at the cap, which has no cause of its own.
- **`activeRead` is live work only (F10):** the status DTO's `activeRead` is the newest `generating` row; a failed attempt appears under `lastAttempt` (with `capped` and the attempt total the cap counted) and only while it is newer than the read on display. A terminal failure used to sit in `activeRead` forever, so the block read "read failed — attempt_cap" and nothing else.
- **Callout unit agreement (R-D24):** where the guidance metrics naming a label all carry a unit and none matches the proposal's parsed unit, the callout is refused — a real metric name with the wrong kind of number. A figure-less guidance clause (unit null) types nothing and leaves the proposal eligible; R-D1's anchoring OR is untouched.

## 2026-09-04 — Live print v2 slice E (outputs are buttons)

- **Migration 092 adds TWO columns, not one (R-E10).** `provider_message_id` (the RFC 5322
  `Message-ID` the Mac mints and sets on the wire — not a provider receipt) and
  `provider_response` (the relay's own reply line, `info.response`, e.g. `250 2.0.0 Ok: queued as
  …`). The Message-ID is ours; the response line is the provider's, and it is the only place a
  provider-side identifier would ever appear. `042_earnings_emails.sql` puts a CHECK on `phase`,
  never on `error`, so `'sending'` and `'delivery_unknown'` needed no schema change of their own.
- **`delivery_unknown` is terminal and blocks automatic resends** (spec §7). It is reconciled by
  hand through `POST /api/earnings/email` in manual mode — either `markDelivered: true` (confirm,
  nothing sent) or a plain refire (a real second email) — with the stored Message-ID as the handle.
- **An unknown delivery claims the phase** (R-E4). There is no way to abort a nodemailer send, so
  "we do not know" is treated as "assume it went out": the mac-sent marker is written before the
  running marker is released, and no automatic sender — cloud included — will try again.
- **The reaper's flip claims the phase through the SWEEP tick, not one step later (R-E4b) —
  corrected from the plan's original reasoning.** `findEmailCandidates`
  (`lib/calendar/enrichment-runner.ts`) LEFT JOINs `earnings_emails … AND ee.id IS NULL` on both its
  preview and recap SELECTs, so ANY existing audit row — a freshly-flipped `delivery_unknown` row
  included — removes the event from candidacy; the send path is never invoked for it later, so no
  marker would ever be written from that pass. `reapStaleEarningsEmailClaims` therefore returns
  `flipped: Array<{eventId, phase}>` itself, and `runEarningsEmailSweep` writes one mac-sent marker
  per flip (fail-open) immediately after the reap call, in the same tick that did the flipping.
- **A send is ambiguous only when the message may have been transmitted (M-E14).** Wedging a recap
  that certainly never left is worse than one extra retry; the opposite mistake sends twice. Pinned
  against nodemailer 8.0.4's own `code`/`command` assignment.
- **A manual refire never destroys a delivered email's stored copy (M-E13).** The refire's
  `sending` transition writes only the message id at claim time; `ai_output_md` is replaced only at
  `markEmailSent` — one step later than contract §1's "prose at `sending`" describes, deliberately.
  So a refire that fails or ends unknown leaves the previously delivered body intact, and a
  definitive rejection additionally restores `error`, `sent_at` and the prose exactly as they were.
- **The nudge is an explicit desk action (M-E17):** no mute check, no recipient allowlist check —
  the body carries no recipient, so a press can only ever reach `BRIEFING_EMAIL_TO`.
- **The send-recap gate re-states the promote route's pair-completeness and promote-identity
  rules, not its whole gate (M-E16 / R-E-C3 / R-E-C4 / R-E-C6) — narrower than the plan's original
  text.** It mirrors the accept route's EPS selection exactly: by accepted-ness (adjusted preferred,
  GAAP fallback), THEN a reported value required on the CHOSEN line. Its promote-identity check
  normalises both sides through `mergeFinnhubActual`, the same formatter the promote path uses, so
  a formatting-only rewrite (the Worker renders revenue through `toLocaleString`, the local
  formatter does not) can never wedge the button shut — if the two genuinely disagree the desk is
  told to promote again. It deliberately does NOT model the route's supersession recheck
  (R-E-C6): the route also allows `forceSuperseded`, and modelling the recheck naively would wedge a
  deliberately-forced promote's recap shut with no escape — telling "contradicted since the
  promote" from "contradicted and promoted on purpose" needs state this slice does not carry. The
  desk's protection there is the panel's own "superseded — re-verify" state plus the fact that
  sending is an explicit button press. A parity test drives `POST /api/print-watch/accept` over a
  5-row matrix to prove gate and route agree, including the accepted-but-blank-adjusted-EPS row.
- **The manual entry points moved to `lib/earnings/send-service.ts` (M-E19), and
  `SEND_TIMEOUT_MS` / `SENDING_STALE_MINUTES` stayed in `lib/digest/send-earnings-email.ts` rather
  than moving to the service (M-E5) — both to keep the module graph a DAG.** The service imports
  `send-earnings-email.ts` for the claim state machine; moving the constants the other way would
  make that an ESM cycle.
- **The cloud pre-check moved into the service (R-E6) — corrected from the plan's original text,
  which said it "stays in the sweep."** `checkEarningsCloudMarker` now runs inside
  `sendEarningsCandidate` for the two AUTOMATIC modes (`sweep`, `nudge`) only — a human refiring is
  asking for a second copy on purpose — and the sweep loop's own copy of the check was DELETED. It
  used to live in the sweep only, which left the nudge free to duplicate a recap the Worker had
  already delivered. The 07:45 morning debrief keeps its OWN per-member pre-check
  (`debrief-send.ts`) — a different question asked over a batch, not the same check relocated
  twice.
- **`scripts/rehearse-additive-migrations.ts` needed a real fix for 092, not zero code change
  (M-E11, corrected).** `isColumnAppend` compared the `CREATE TABLE` body as a string PREFIX, which
  is wrong whenever SQLite inserts the new column before a trailing TABLE CONSTRAINT — exactly
  `earnings_emails`'s shape (it ends in `UNIQUE(event_id, phase)`). Slices before E never hit this
  because 090/091 CREATE tables rather than ALTER them. The rehearsal against a `VACUUM INTO` copy
  of the live database FAILED on the first run; `isColumnAppend` was rewritten to compare top-level
  ITEM LISTS (paren/quote-aware, with stored `--`/block SQL comments stripped first — 19 of 78
  live tables carry them) rather than a string prefix, rejecting an inserted table constraint.
  Re-run: PASS, `column-append: earnings_emails` for both new columns.
- **Paper is never privacy-masked (M-E9).** Deliberate: the pre-print worksheet has always printed
  real figures, and a masked fill-in sheet is not a sheet.
- **`RecapSendState` is spelled `"unsent" | DeliveryStateWord`, not five re-spelled literals.** The
  display word `"sent-by-cloud"` is byte-identical to the DB sentinel and trips
  `tests/repo/no-handrolled-email-states.test.ts`; `"in-flight"` and `"delivery-unknown"` do not
  collide (they differ from `'sending'` / `'delivery_unknown'`) but the alias covers all five
  uniformly. The resolved value set is unchanged and is pinned at compile time by a
  `Record<RecapSendState, true>` exhaustiveness check — a false positive of that guard, worth
  knowing about since it will recur wherever a display word happens to match a DB sentinel.
- **Disputes recorded for the user, not resolved by this slice:**
  - **R-E1 — accepted callouts are dropped from the recap's read block entirely**, while the read's
    own prose lines (`read`, `call_watch`) stay, sanitised. The prose was generated under slice D's
    own prompt contract and the recap already carries the desk's call note verbatim, so it
    introduces no new privacy class while being exactly the context the "recap is blind" TODO
    complained about — but the desk may still want the callout figures themselves in the email. If
    ruled the other way, the fix is two `parts.push` lines plus one test.
  - **R-E6's fail-open markers.** Every marker write (mac-sent, running, clear) is logged and
    swallowed on failure everywhere in the service; the DB flip, not the marker, is what actually
    blocks a local resend. If marker delivery becomes unreliable this trades an occasional
    duplicate Worker send for never blocking a legitimate local one, and that trade carries no
    retry path today.
  - **R-E8 — no delivery-attempts table.** `earnings_emails` stays a CURRENT-STATE row per
    (event, phase); a refire overwrites the previous attempt's message id and nothing logs the
    prior attempt. Considered in review and deliberately deferred — see `docs/plans/TODO.md`.

## 2026-09-04 — Live print v2 slice F (Today layout, Hub live controller, extra metric lines)

- **Today is one earnings surface.** Alerts, Nearby Levels, the cockpit and the print panel leave the page; Significant Moves and Momentum Pulse move to Analysis · Diagnostics; the IBKR block becomes one line linking to Accounts. Reason: spec §2 ruling and §4.6.
- **`EarningsHubLive` is a client PROVIDER around server-rendered rows**, not a client re-implementation of the Hub. `EarningsHub` keeps its eight `db` reads and adds the cockpit payload; per-row client leaves (`LivePrintSlot`, `EarningsRowChips`) read one shared context. Reason: it is the only shape that keeps the db on the server and still gives every row one poll.
- **The expansion is a plain block sibling, not a grid span.** `.earnings-hub-desktop` is `display:block`; the CSS grid lives on each row. `col-span-full` there would be inert.
- **At 1280 with the rail open the Hub is already the mobile layout** (`globals.css`, 768–1535px + `data-chat-rail="open"`). The desktop-grid-with-rail case starts at 1536px.
- **Auto-expansion is transition-based and first-load-silent**; a manual toggle wins and is remembered per PRINT, so a date correction that re-homes a row onto a new print does not inherit the old preference. **Corrected during the build:** the open/closed decision is made ONCE per print inside the provider, keyed by event id, not once per responsive twin — the first shape let the desktop grid row and the mobile card disagree the moment a manual toggle happened at the 1280 chat-rail-open boundary, where both twins can mount. Only the currently visible twin renders the body.
- **Retirement is a RENAME.** `print_watch_lines`' PK is `(print_id, metric_id)`, so a retired row takes `<metric_id>~retired~<n>`. Slice B declared the `retired` state and never produced one; `recompileContracts` is its first producer. **A branch review Critical, closed before this landed anywhere live:** the rename must also re-tag every candidate inside the retired row's own `candidates_json` to the new id (`retagCandidatePool`) — `collectCandidates` has no state filter, so without the re-tag a later document repeating the OLD reading would turn the fresh line green under a definition it was never measured against. The bug was live the moment `saveBogeyWithRecompile` started calling `recompileContracts` on every save, in the same session it was caught.
- **The prepare status line reads `GET /api/earnings/worksheet?eventIds=`,** because `GET /api/print-watch/status` exposes no prepare state. A `pending` `ir_baseline` on a symbol with no stored IR page is the normal resting state and renders as "waiting on an IR page" (`PrepareStatus`), never as stuck.
- **`PUT /api/print-watch/sources` gets its first UI** (`IrPageField`) — slice B shipped the route with no caller. Slice F's only other touch to that route file is a new, separate, read-only `GET` for the field's initial value; `PUT` is untouched.
- **The promote control stays visible on both sides of the E/F merge boundary.** Read literally, the plan puts promote inside `PrintOutputs`, which renders nothing until slice E's `outputs` field exists — which would have deleted a working control from the sheet for the whole window between F merging and E merging, exactly the window that contains live prints. Shipped instead: `PromoteButton` is exported from `PrintOutputs.tsx` and rendered directly by `LivePrintRow` whenever `outputs` is absent, and by `PrintOutputs` (via a `promote` prop) once it is present — one control, two render sites, same three 409 confirms.
- **A mutating control's busy state clears only once its refetch has LANDED.** The poll controller's `refresh`/`refreshAll` return a `Promise<void>` that resolves after the run has actually settled (applied, dropped as stale, aborted, or errored) — never merely after the request is issued — so `onChanged()` cannot return before the row it just mutated has re-rendered. Without this, an accept button re-armed while the sheet still showed the pre-mutation value, on the surface where the desk accepts machine-read numbers against a clock.
- **The Δ column is masked whenever the bogey is** (TODO ruling (ii), 2026-09-04): a masked bogey beside a clear Δ is recoverable by division. Shipped further than the plan anticipated: under privacy mode the Δ cell renders a NEUTRAL colour rather than green/red, because a coloured Δ beside a masked bogey still tells a shoulder-surfer whether the print beat the desk's number even with the figure itself hidden. This is the faithful reading of the prior masking ruling, which spoke about the value, not the colour — it changes what privacy mode looks like on this surface and is flagged for confirmation (`docs/plans/TODO.md`).
- **The bogey content-column TODO closes with a guard, not a merge:** `CONTENT_COLUMNS` gains `extra_metrics_json` and `tests/repo/bogey-content-lists-agree.test.ts` pins `CONTENT_COLUMNS ⊆ BOGEY_CONTENT`. The two lists keep their different meanings.
- **F adds no migration** (spec §5) and never edits `lib/earnings/**`, `lib/calendar/**`, `lib/digest/**`, or the Worker — slice E owns those. The one exception on the print-watch surface is a single new read-only `GET` added to `app/api/print-watch/sources/route.ts` for the IR-page field; every other `app/api/print-watch/**` route is untouched, and the two slices otherwise share no file.
- **A `"use client"` boundary guard allowlists three provably pure server-tree modules rather than banning the trees outright.** `tests/repo/hub-live-client-boundary.test.ts` lets a Today client file value-import `@/lib/earnings/actuals-validation`, `@/lib/earnings/format-bogey-fields` and `@/lib/calendar/date-utils` — the three such imports that already existed on `main` — and separately asserts, TRANSITIVELY, that each stays free of `node:`/`better-sqlite3`/`@stoqey/ib`/`@/lib/db`/`@/lib/ai/` imports. The guard's real target is `@/lib/earnings/cockpit-stages`, which drags `@stoqey/ib` across the boundary; a blanket ban that red-lit three clean modules would have been deleted by the first person it inconvenienced. `BogeysEditModal.tsx` separately re-declares the five-field `RecompileReport` display shape rather than `import type`-ing it from `@/lib/print-watch/recompile` — the guard is a text scan that cannot see `import type`, so the type-only import still reds it; re-declaring follows the same precedent `hub-live/types.ts` already set for `@/lib/queries/earnings-cockpit`.
- **Known gap left for the merge session, not fixed on this branch:** the retirement re-tag above (a correctness fix) has a side effect on `app/api/print-watch/accept/route.ts`, which is outside slice F's edit list — its per-candidate branch now matches a retired row's re-tagged pool, so that route can accept onto a retired line and render it as a normal, permanently-verified line. No UI path reaches it and it cannot reach promote or any outbound send. The fix must key on the `~retired~` id substring, never on `state` — `state` is exactly what the bug flips. Detail: `docs/reference/earnings-pipeline.md` §Extra metric lines and recompilation.

## 2026-09-08 — Claude/Codex coordination helpers (register, locks, sandbox, smoke, deploy wrapper, hook repair)

- **One shared coordination directory, not per-branch copies:** `$(git rev-parse --git-common-dir)/portfolio-desk-coord` is reachable from every worktree of the repo, never tracked, never bundled. Rejected: a `docs/` register (would be committed and forked per branch) and a home-directory path (not repo-scoped).
- **Locks are `mkdir` directories with an `owner.json`** (macOS has no `flock`). Stale = TTL expired AND holder pid dead (pid + `ps lstart` start time to defeat PID reuse). The tool never breaks a live lock; `--break-stale` and `--force-live --reason` are explicit and logged. Session-end authorization does not override a lock; the holder is the reported blocker.
- **Deploy goes through a checked-in wrapper** (`npm run deploy`) around the unchanged `electron:pack` → `verify-bundle` → `electron:install` chain: locks first, preflight (main checkout on `main`, clean tree, HEAD == origin/main and == `--commit`, TODO reconciled, no `.wrangler` leak), exit codes captured immediately from `PIPESTATUS[0]`, post-verify by installed BUILD_ID + a NEW :3099 listener whose executable is under `/Applications` + codesign + `/login`. Deploy evidence is never written as `tested_commit`.
- **Browser verification is task-scoped:** own VACUUM DB copy, own port (3090–3096), own minted session, `.env*` keys pinned empty, `TWS_HOST=192.0.2.1`; smokes serialize on the `browser` lock and close only their own agent-browser session (the shared `close --all` cleanup was the 09-06 contention). `verify-smoke.sh` gained additive env hooks only; defaults unchanged.
- **Claude hooks:** `CLAUDE_FILE_PATHS` does not exist (binary + docs) — the eslint/security_type PostToolUse hooks had been no-ops since they were written; replaced by a stdin-JSON, read-only, edited-file-only check with no per-edit `tsc` (Codex request: type-check once at completion). Missing verification evidence on a dirty tree blocks the stop once (parity with Codex's Stop hook); the second pass lets go with an explicit unverified message. The Stop hook stops running the full suite at every stop (and stops masking its exit through `tail`): it uses Codex's `verify.sh status` when present, else `verify:changed`, blocks once per stop cycle on a real failure, and reports advice as a `systemMessage`.
- **AGENTS.md corrected:** Codex loads at most one instruction file per directory, so with `AGENTS.md` present `CLAUDE.md` is NOT auto-loaded by Codex. The structural fix (move the CSV contract to `docs/canonical-csv-guide.md`, delete `AGENTS.md`) is filed, not done — deleting a file needs the user's call.
- **Codex review fold (round 1, REVISE, 25 findings):** accepted lock tokens/pid-start/incomplete-lock grace/signal forwarding, pushed+commit independence, listener-pid post-verify, dotenv pinning, TWS barrier, DB path canonicalisation, manifest-gated smoke, `systemMessage` advice, `tsc --incremental false`. Rejected/deferred with reasons: lock adoption by the nightly QA scripts, revision-checked task updates, process-tree supervision (needs a daemon), an in-app build stamp (production code), fallback runner "unverified vs passed" (resolved by Codex's runner). Detail in the spec §11.

## 2026-09-10 — Verification evidence and explicit handoff state

Shared runner `scripts/verify.sh` is the verification interface for both agents. Focused checks cover working diff or explicit-base task diff; completion records full-suite evidence tied to commit and dirty state. Stop checks evidence without rerunning the suite; missing evidence blocks once. Command locks serialize even identical task IDs and release tokens on spawn failures. User-facing handoffs name State, Waiting on and Next action; a message file is not an active-agent acknowledgement. Session-end closeout remains owned by the receiving agent. Implementation: `796ea7d8` plus Claude's completed coordination commits through `651823b9`.

Deployment identity correction (`cb00feea`): Next changes its process title, so argv is not reliable identity evidence. Production verification requires both the installed standalone cwd and the immediate parent's executable from macOS process metadata. Missing metadata fails closed. The original wrapper exit70 is preserved; build/sign/install passed, and the corrected checker verified the live app independently. No rebuild for a deployment-tool-only change.

## 2026-09-11 — Nightly-QA backlog landing (PRs #69–#76) + user rulings

- **Land through an integration branch, review before merge, cherry-pick what leaks.** Eight PRs were merged in order onto `claude/qa-landing-2026-09-11`; four parallel read-only Opus reviews (two PRs each) ran BEFORE anything touched main and returned LAND-WITH-FIX on every PR. Three original commits carried real data in their messages or fixtures (research-corpus counts; real tickers with exact share counts; a real held option with strike, premium and exit level) and were re-landed as sanitized cherry-picks with direction-only messages; those PRs were closed unmerged and their remote branches deleted, the leaked SHAs filed for a GitHub Support purge decision.
- **Charts landing precedence (user ruling): last viewed → largest currently-held position → alphabetical** (refined 2026-09-13: tier 2 is the largest currently-held position that has cached daily priced bars — see the 2026-09-13 entry). The code already behaved this way; PR #75's docs and test claimed the reverse and were corrected. The one-frame server-default→last-viewed swap stays (a cookie mirror of localStorage was rejected as a second store that can disagree).
- **Earnings reconciler (user ruling): a manual row counts as the reported print only on its own evidence** — desk-accepted actuals, or created on or after the print date and within one day. A manual row created before the print as a guess is a phantom: split off AND stripped of the vendor-inherited actuals/enrichment so it can never send a second recap. Every manual row in a cluster is judged, not just the first.
- **Conflict resolution: `describeRefreshFailure` beats the extracted 429 formatter**, then both Analysis AI cards share one `refresh-failure-message.ts` (subject-parameterised, minutes granularity, two 429 reasons: daily window vs last-attempt-failed). A rate limit renders as an expected state, never in the loss colour.
- **Protective-put max loss counts the uncovered shares** (worst case is the min over P=strike and P=0); breakeven spreads the premium over every share held. Two fixer tests that had enshrined the understated numbers were corrected, not preserved.
- **Every scanner skip reason is a banner count.** The Scan-now banner had mirrored two of four reasons; the armed-universe SQL is one shared fragment so the scanner and the banner cannot drift.
- **Deploy after landing** (user ruling) through the checked-in deploy wrapper; ledger rows flipped to `merged` with the landed SHAs.

## 2026-09-13 — Nightly-QA landing (PRs #77–#80) + user rulings

- **Shorts belong on the Today IBKR line (user ruling, closes the 2026-08-30 product call).** The name count and the day move include short positions, as the Accounts page already did. The day percent divides by prior-close GROSS exposure (Σ |each position's prior value|), never net exposure — a hedged book must show a finite percent, not a dash beside a dollar figure. The aggregation lives in a pure helper in `lib/queries/today-holdings.ts`.
- **Charts landing precedence refined (user ruling): last viewed → largest currently-held position WITH cached daily priced bars → alphabetical; never an option contract.** A first visit must never open on the "No cached price history" screen. The coverage gate mirrors the chart reader's filters (`bar_size = '1 day'` + the priced-bar guard), so the two cannot drift. The JPY placeholder FX row stays a separate open decision; the gate only stops it from choosing the Charts default.
- **Portfolio-derived COUNTS are leaks, in commit messages AND in source comments / test fixtures.** Two nightly commits named the size of the earnings scan universe and the number of single-contract holdings; both landed as sanitized cherry-picks (PRs #79 and #80 closed unmerged, remote branches deleted), and the Finnhub commit was amended again when the landing review found the same figures in its comments and fixtures. A pre-existing cash-flow test fixture that described a dated live finding was rebuilt from synthetic rows.
- **A fix that answers an open `[USER DECISION]` / "product call" TODO item is surfaced for ratification before it lands**, even when the code is right (this landing: shorts on Today). The landing review brief now lists that class explicitly.
- **The concentration-metrics fix is landed as a partial:** it sums whole positions per security (correct), but Concentration Metrics, Risk Decomposition and Position Risk still draw three different row universes (shorts, unpriced-row fallback, matured bonds). The ledger row stays open and the residual is filed in TODO rather than closed on this commit.
- **Deploy after landing** through the checked-in deploy wrapper, as on 2026-09-11.

## 2026-09-14 — Sixteen open decisions ruled (JPY FX row + the 09-12 and 09-13 QA decision records)

All recommendations accepted as filed in `qa/findings/DECISIONS-PENDING.md`; code halves become nightly-fixer auto rows, data halves are user-run (register task `user-run-data-steps-2026-09-14`).

- **FX placeholder rates are refused at write time, never deleted.** The TWS derive path must not write a near-1.0 rate for a non-USD currency; the JPY row is then repaired from the authoritative exchange-rate source and valuations recomputed. Deleting the row was rejected because every reader falls back to 1.0.
- **Never press tax-lots Recompute on the live book until the engine gap is diagnosed on a copy** (held option positions with fills but zero lots; 33 minted engine closes). The button gains a dry-run before/after summary as the durable UI.
- **Retirement accounts leave the tax report by a real `accounts.tax_treatment` column** (migration shown first, Roth stamped once), not a settings key or a name heuristic.
- **Performance risk tiles use the scope's own daily history**; the cross-scope common floor from 2026-08-19 applies only to the diagnostics comparison surface. `risk-scope-window.test.ts` re-pins to that split.
- **Moving-average alerts store the resolved threshold at fire time** (migration + alert-insert mutation); old rows render `effective_price`; stale AI sentences age out, no repair script.
- **Reaction snapshots carry a capture timestamp and are omitted when not after the print**; the read side treats an echoed pre-print leg as unusable; scoreboard and prose share one "snapshot captured" predicate across the four parity-pinned copies. Sep-10 rows get a user-run repair.
- **A sync never asserts a human confirmation**: manual earnings rows stay rung-1 locked by source, but only the confirm-date route writes `user_confirmed`.
- **Display honesty:** the Accounts snapshot chip shows a date range when sleeves are mixed; the sector drill-down panel adopts the row's ETF look-through basis; the security hub links pending levels to the inbox rather than growing a second review surface.
- **Small product calls:** the composer is reused as the note editor; import "Try Again" truly retries; lowercase tickers warn in preview and upper-case on commit (lookup change rehearsed on a copy); Google OAuth fields move into Settings with the discover route's envelope fixed; the legacy GOOGL option-attached level is repaired by the shipped script (user-run).
- **TWS never writes FX rates (verified native 2026-09-14).** The derive from `Position.marketValue` produced exactly 1.0 for a yen position because that field is native currency; the write is deleted rather than guarded, `upsertFxRate` refuses any `*_derived` rate within 1% of parity for a non-USD currency as defense in depth, and the only writers left are the IBKR Web API ledger (`ibkr_ledger`, authoritative, runs when TWS is disconnected) and the new `scripts/repair-fx-rate.ts` (`--from-ibkr` or a manual rate; dry-run default). The user runs the repair once; the next sync recomputes valuations.


## 2026-09-15 — Recompute engine-gap diagnosis executed on a copy (the 09-14 ruling's precondition)

Read-only, on VACUUM copies; real figures stay in the gitignored private report.

- **The confidence drop after a Recompute press is unmasking, not damage.** The position-vs-lot integrity scan is dark while the tax-lots convention stamp is stale and lights when the press re-stamps it; the drift it then reports predates the press. The Recompute button is still not to be pressed on the live book until the IBKR direction backfill has run, because without direction evidence every historical short round-trip fails to match and the orphan pass mints synthetic closes that publish phantom realized gains.
- **Runbook order is fixed: direction backfill first, then the v2 recompute.** All twelve IBKR activity batches have their original file on this Mac; the backfill rehearsed on a copy leaves only forex legs, two mixed open/close rows and statement-lag positions unmatched. The engine is idempotent across consecutive runs; the ledger's "non-idempotent" claim was wrong.
- **Remaining drift is classified, not fixed here:** statement lag (self-heals on the next statement import), pre-ledger Vanguard positions with no opening lots (a data-model gap: `is_from_opening_snapshot` has no producer), a cash-equivalent false positive in the drift scan (code fix), the CRWD option re-symbol on the Vanguard side, the FB→META identity merge, and the UBER in-kind quantity. Each repair is its own user decision.

## 2026-09-15 evening — Four ledger repairs run on the user's delegation ("leave these decisions to you")

- **CRWD March-2027 call:** the two February opening legs move to the re-struck symbol (contracts times four, price divided by four) and the August-31 sale that sat in the statement's unsettled section is imported as its own file. Engine and Vanguard agree to the cent on every sale; the remaining basis is the second February lot, i.e. FIFO on both sides.
- **FB→META:** one security row, one ticker change; the pre-rename row is merged into META through the duplicate-security script, whose table list now covers every table with a security_id.
- **Twitter:** the 2022 cash merger is a SELL at the deal price on the corporate-action date from the activity report, not a MERGER/CORPORATE_ACTION row, because only a sell closes lots in the engine.
- **UBER:** the fund's tax estimate lists three carryover lots totalling the full distribution, and the activity report shows the whole distribution reached Vanguard, so the single guessed row is rewritten to the three lots (a new config-driven repair script). Two December-2023 outflows with the exact DAF routing shape and no contribution file are recorded as gifts with fair value equal to the closing price on the transfer date (public market data), flagged in their notes; the January-2025 gift is re-derived under Vanguard's MinTax rule against the true lot set. A stock donation record needs a fair value, so "unknown" was not an option; the alternative — leaving 200 shares as an unexplained transfer — would have left the book permanently off by that amount.

## 2026-09-22 — Frontier-tier structured output: schema counts move to code (print-watch option A); PR #86 landed as sanitized cherry-picks

- **Context:** the 2026-09-20 model-catalog refresh moved the frontier tier onto a model family that rejects forced tool use, so every `generateObject` caller on that tier died with no code change (Trade Reviews, the print-watch first-pass read). PR #85 (`49ce6ffb`) asks the Anthropic provider for native structured output instead. Native structured output rejects array count constraints — `minItems` other than 0/1 and `maxItems` at all (both live-probed today).
- **Ruling (user, option A):** keep the frontier tier for `printWatchFirstPass`; the first-pass schema describes shape only and every count (read 8–10 → ≥6 surviving, call-watch 3, caveats ≤6, callouts ≤8) is enforced after the call in `lib/print-watch/read.ts`, where it already was. Rejected: pinning the feature to the workhorse tier (hides a capability bug behind a tier preference). `tests/ai/structured-output-schemas.test.ts` now fails on any array count keyword in a frontier schema. Convention added to CLAUDE.md.
- **Landing:** PR #85 merged; PR #86 landed as six cherry-picks with three commits sanitized (a source comment and a test carried the live book's effective-position count and HHI; replaced with synthetic 12.48 / "below 0.1"), so PR #86 is closed unmerged and its original SHAs join the purge-decision list; the 09-20 fixer branch (7 commits, wrongly recorded as "0 ahead") merged; the 09-17 fixer branch was already on main via Codex's `0052ec8d` and is not landed twice. Three read-only Opus reviews → seven-fixer wave (one owner per file), all LAND-WITH-FIX items closed on the branch.
- **Open ruling filed (not decided):** the Herfindahl is computed over SIGNED weights when a short is held; a short both adds `w²` and shrinks the denominator, so the index is unbounded (a long/short pair can print an HHI above 1 and "~0 equal positions"). Live impact negligible today (shorts ≈0.1% of gross MV). Gross-|MV| weights are conventional. Needs the user's call before shorts grow — TODO `[USER DECISION]`.

## 2026-09-22 (pm) — Herfindahl over gross weights; position risk excludes matured securities

- **Ruling (user): gross |MV| weights.** Concentration Metrics and Risk Decomposition now divide each position's absolute market value by the sum of absolute values, so the index stays in [0,1] with a short held (the pathological long 100 / short −60 pair reads 0.53, not 8.5). The ">5% of portfolio" warning and `top_positions.weight_pct` use the gross weight; market values keep their sign. The universe ranks by absolute size (ties by symbol), so a dominant short leads the Top 10 list and shows as negative dollars. The signed `concentrationTotalValue` helper was removed rather than left beside the gross one. A latent defect surfaced on the way: the universe's `ORDER BY market_value` resolved to one unaggregated account leg, so a security split across accounts ranked on whichever leg SQLite picked; it now orders on the aggregate and is pinned.
- **Ruling (Claude, delegated): `computePositionRisk` excludes matured securities**, ET-anchored, on both its position and total queries — a redeemed bond is not a risk position. Shorts and unpriced positions stay out of that computation (risk contribution needs a price and a return series), documented as the remaining divergence from the Concentration universe rather than folded, because a full fold would change every published risk figure for a labelling benefit.

## 2026-10-02 — Earnings reconcile: a same-date or already-delivered manual row is the print

- **Ruling (user, options 1 + 2 together).** A manual, user-confirmed earnings row dated on the reported print day IS the print, whatever its creation time; only a row a day or more off can be a phantom under the 2026-09-11 rule. Separately, a row that owns print evidence (a delivered recap sent on or after its date, a delivered preview within a day either side, or an accepted print-watch line/callout) is never a phantom, and `clearInheritedActuals` refuses to clear it.
- **Why.** The 09-11 phantom test looked only at creation time versus the print, so a row the user confirmed shortly before a release on the correct date lost its actuals at the next whole-book reconcile; the vendor twin resurfaced without the sent-email history and the morning debrief sent a duplicate recap. This happened live (one cluster). The evidence windows are phase-aware so a phantom dated after the print that holds a dragged recap still splits.
- **Repair.** `scripts/repair-reconcile-stripped-actuals.ts` (dry-run default, `--apply`, backup first) heals clusters the old logic already stripped; it never deletes email rows (a duplicate delivery stays on the superseded twin as a record).
- **Side fix.** The per-loser fold is shared (`createTwinFolder`); the reconcile loop now runs the event-state merge for every losing row (the old `||=` skipped it after the first change in a pass).

## 2026-10-02 — Only broker-statement evidence mints a saved synthetic close

- **Ruling (user, option A).** A `RECONCILE_CLOSE` is minted only when a pair's newest STATEMENT-GRADE holdings row is zero: a statement-prefix row, a `:stmt` closed-equity tombstone, or a legacy unsuffixed tombstone justified by a same-date statement-prefix row in the same account. A position flat only in a live TWS / IBKR Web API / Plaid snapshot keeps its open lots and renders "pending statement" (excluded from Unrealized, described as pending in chat, a `statement-lag` integrity warning that never caps confidence).
- **Why.** The nightly "Recompute is non-idempotent" finding was stored-vs-engine drift: every live sync bumped the tax input generation and live tombstones minted persisted closes at arbitrary snapshot-day prices (several real fills collapsed into one close; partial reductions ignored; dates moving on every round-trip). Two presses on one DB were always identical.
- **Mechanics.** `statementGradeHoldingSql` / `liveOriginHoldingSql` (lib/db/holding-sources.ts, row-alias form) are the single classifier for the engine gate, generation bumps, the pending read model (`lib/queries/pending-statement.ts`) and the closed-equity statement pass, which also confirms a live flat dated before or on the statement date. Live-only writes no longer bump the generation. The convention stamp gained a revision (`v3r2`) so ledgers from the old gate read stale until recomputed; v3-family broker acceptance survives. Every `RECONCILE_CLOSE` consumer is classified by a static guard (tests/repo/synthetic-close-consumers.test.ts); statement-backed closes stay estimated and non-filing.

## 2026-10-05 — Eleven QA rulings; one reopened after review

- **Rulings (user).** (1) Short lots join the pending-statement rule: a live-flat short carries no market value and waits for statement evidence (build after the September import). (2) A manual earnings add may not store a slot and a time on opposite sides of the session: the add is refused with its own acknowledgement, and the picker labels carry no clock time. (3) Slot-less vendor earnings rows: history first, then time unknown. (4) BUY-sign era: the guide carries the caveat and the import preview gets a near-duplicate check; stored keys are not rewritten. (5) Hardcoded macro events cover the full horizon and an unfetched week says so. (6) The Assign-lots quantity is masked until focused. (7) The 8-K card links to the filing now; exhibit ingest later. (8) A note written from an option hub is filed under the underlying. (9) Resolved sector gaps are filtered at read time. (10) The classification-card finding folds into the existing coverage item.
- **Reopened: ruling (3).** Both halves change more than display. For a slot-less row the accept floor, the enrichment window and the recap floor read the stored time, so a history-derived time can open those gates early on one past print, and a missing time makes seven pipeline readers skip the row. Only the display of a missing time shipped. A second ruling is needed: a display-only time, or a due-time rule for time-unknown rows on both the Mac and the Worker.
- **Design note from review.** The slot guard and the vendor-supersede guard take SEPARATE acknowledgements (`forceSlot` and `force`); one flag answering both let a single click override a warning the user never saw.

## 2026-10-05 — Overnight backlog run: review findings that became rules

- **Roll-up reconciliation never nets rows.** Grouping broker and engine rows per disposal bridges a difference in row granularity only; when both sides have the same row count the rows must agree one-to-one, otherwise two offsetting errors cancel.
- **A statement-total conversion ratio needs single-sign rows.** The IBKR per-currency block ratio (Total in USD over native Total) is a rate only when the rows share a sign; a mixed-sign block is skipped with a warning, never converted.
- **An as-of computation bounds every read by the as-of date.** Holdings as of a past date with a price series running to today is look-ahead.
- **A retry cap counts every layer.** The recap modal's two-attempt cap turns off the SDK's own retries and never retries a refusal or a top-rung truncation.

## 2026-10-06 — Second-round rulings after the overnight run

- **Slot-less earnings times: display only (option A).** For a vendor earnings row whose stored time is only the default, the screen shows the company's usual time marked as an estimate, a usual side of the session when at least two vendor-sourced reported prints inside 400 days agree, or "time unknown". The STORED time and every automation reader (accept floor, enrichment window, recap floor, sweeps, the Worker) are unchanged, and outbound emails still print the stored time. A repo guard limits the display helper to `app/` and the Today releases query so no gate can come to depend on an estimate. Consequence accepted: a pre-market reporter with a slot-less vendor row still gets its automatic results and recap after the stored afternoon time.
- **Cash before an account's first statement anchor: back-stepped (yes).** Rows dated before the first resolvable anchor carry the anchor's cash residual stepped backward through recorded external flows, the mirror of the forward stepper (trades never step cash; in-kind legs excluded; not clamped). Measured on two copies of the live book, old engine against new: no row differs today, because no account has a daily row dated before its first statement. The rule matters only if price history is ever backfilled earlier than the first statement.
- **Same-date split guard: unchanged (no).** A split dated on the same day a position reads zero does not block the statement-evidence close; only a later split does, as designed on 2026-10-02.
- **Print-watch early-open stamp on merge: unchanged (no).** A merged earnings row keeps the earliest "opened early" stamp; the old cleanup note is closed as won't-do.

## 2026-10-06 — Landing PR #99 (nightly fixer, four fixes)

- **Stored consensus estimates are sticky (user ruling).** The shared calendar upsert never clears `consensus_estimate` or `previous_value`: a fresh list that omits one keeps the stored value, for every source. Accepted trade-off: an estimate a vendor later withdraws stays, and it feeds the beat/miss call. The alternative was estimates vanishing on release morning.
- **A chat turn adopts the conversation the server names, never one it infers.** The fixer's version compared the browser's clock with the server's timestamp; a phone clock a few seconds ahead would have split a chat into one-turn conversations. The client now reads the `X-Conversation-Id` header on the turn's own response. Rejected: clock comparison; taking the head of the conversation list (sorted by last update, shared across devices).
- **A market move is a price move; direction rides beside it.** With shorts in the biggest-movers universe, each held name carries `position` (long / short / mixed) and the tool description tells the model a rising short is a loss. Rejected: flipping the sign for shorts (one symbol can be long in one account and short in another, and the figure would stop matching the quoted price move).

## 2026-10-06 — Rulings on the six high-severity QA findings

- **Equity curve: real moves, anchored.** Each recorded daily value is plotted with the gap to the next statement spread evenly across the month, so every recorded move survives and the curve still lands on each statement. The straight time-interpolated fallback goes; a month whose dailies are too incomplete draws a captioned straight segment. The chart carries an "anchored to statements" caption and the tooltip shows the recorded value. Rejected: verbatim dailies with visible month-end steps; keeping the smoothing behind a caption.
- **Diagnostics risk window: common window stays, both cards name theirs.** The 2026-09-14 ruling stands (one comparison window across scopes). The risk card and the regression card each caption their window and observation count. No number changes. Rejected: per-account history on the risk card; shortening the regression.
- **Transcript fetch: guard first, fiscal mapping second.** A fetched transcript is cached only when its call date sits near the print date; otherwise nothing is stored and the fetch retries. Fiscal-quarter mapping follows. Stale cached rows are purged by a dry-run-default repair script the user runs.
- **Guidance and Risk Factors: fix the slicer and repair stored rows.** The extractors skip opening logistics, safe-harbor text and filing cover pages, and never give one paragraph to both sections. A dry-run-default repair script re-runs them over stored rows; the user runs it on the live database after a rehearsal on a copy. Rejected: a model call per transcript; hiding bad sections at render time only.
- **An actual saved before the print: shown, marked pre-release.** Until the release instant passes, Today and the Hub row show the figure with a "pre-release, entered manually" chip and muted styling. Display only: the save path and the email gates do not change. Rejected: hiding it until release; refusing early saves.
- **Release-time slot guard on vendor rows: re-check before deciding.** The finding was last seen on 2026-09-13 and the 2026-10-05 run shipped related guards. The sweep re-tests it on the current build; it closes if gone and returns with fresh evidence if not.

## 2026-10-06 — Rulings on four medium QA findings (second batch)

- **Giving lot assignment: warn and confirm.** Every donation edit that recomputes the tax-lot ledger says so, asks to continue, shows progress and reports what moved. The recompute stays whole-ledger. Rejected for now: per-security recompute (an engine change for the planned recompute program); marking the ledger stale and leaving Giving on old figures.
- **Currency conversions: their own labelled block.** Conversion lots are classified at read time and shown as "Currency conversions (Section 988, ordinary income)", outside the open-lot count, the gain tiles and the Form 8949 exports. No data change. Rejected: dropping them from the engine (the gains would be tracked nowhere); hiding them unlabelled.
- **Enrichment failures: account-level errors never use up retries, and there is a Retry action.** A billing, rate-limit or outage failure leaves the article queued. Unfilter and a Retry action re-queue an article. Recovering rows already dropped is a separate user-run repair.
- **Reactivating a triggered level: confirm and keep the record.** Re-arming a level the price has already crossed needs the same confirmation as approving one, through the shared trigger check, and the row keeps its last-fired price and date.

## 2026-10-06 — Rulings on four medium QA findings (third batch)

- **IBKR monthly return rows: one convention, in one step.** The parser stores a fraction like every other source, the readers that corrected for IBKR drop their special case, and a dry-run-default repair script (user-run) rescales the stored rows. The code and the repair land together; a gap between them makes readers double-correct. Chosen over the staged route (a shared reader helper first) to avoid carrying two conventions.
- **Open lots exceed the position on two IBKR names: find the missing sales first.** The activity report is searched for the real sale rows and they are imported. If none exist it comes back as a reconciliation gap. Rejected for now: letting the engine close the excess (it guesses lots and prices and can hide import gaps).
- **Expired options in Open Lots: out of the totals now, real closes imported later.** Contracts past expiry leave the open-lot count and the unrealized tile, with a line saying how many await a closing entry. Their real outcomes are transcribed at the next statement import. Rejected: an engine-made expired-worthless close (an assigned or exercised contract would be booked as a total loss).
- **Existing Home Sales: stop tracking it.** FRED no longer publishes dates for the release, so it leaves the tracked list, and the refresh summary names any row it removes. Rejected: a hand-maintained schedule from the trade association's calendar (one more table to keep current).

## 2026-10-06 — Rulings on four medium QA findings (fourth batch)

- **Two hand-entered earnings rows for one company: both stay.** The sync never chooses between two dates the user typed, and the refresh result names every row a sync hides. Rejected: refusing the second add; keeping the supersede behind a Restore control.
- **Scenario stress on option legs: full repricing.** Each leg is repriced at the shocked underlying instead of scaled by one delta. Chosen over the model-free intrinsic floor. Two inputs are still open and come back to the user in a short spec: where each leg's implied volatility comes from (broker data, never a guessed figure) and how volatility is assumed to move under the shock.
- **Options take their underlying's sector.** An index-fund option lands in the fund's own bucket instead of a model-assigned sector; a dry-run-default repair script (user-run) resets existing rows. The fund bucket can then read above 100 percent net exposure at a single-account scope, which is correct. Possible follow-up: spreading index-option exposure across the fund's sector weights.
- **Holdings footer: inline disclosure, one commit with its sibling.** The footer says how many positions carry no cost basis and are left out of Cost and Gain. Same ruling as 2026-09-09; the two findings ship together.

## 2026-10-06 — Rulings on eight more QA findings (fifth batch: five fold-ins, three new)

- **Holdings footer, two more findings: folded into the inline-disclosure ruling.** The footer states how many positions carry no cost basis and are left out of Cost and Gain; the three footer findings ship as one commit. Rejected again: shrinking the headline Value to make the subtraction tie.
- **Footer totals that do not tie: same commit as above.** Disclosure wording covers the count and value of positions without a basis.
- **Second pre-release actual finding: folded into the pre-release chip ruling.** One build covers Today releases and the hub stage chips.
- **Slot-less earnings rows showing a definite time: already ruled and shipped on 2026-10-06 (display only).** The sweep confirms it gone and closes it; no new build.
- **Expired options counted as held in the data-health header: folded into the expired-options ruling.** They leave the counts by expiry date; a dry-run-default script (user-run) retires them afterwards.
- **Giving, implausibly low basis: flag now, repair when known.** A donated lot whose basis is under one percent of its market value is flagged on the row and left out of the year's avoided-gain total. A user-run repair corrects the lot once the real basis is transcribed.
- **Rate shock, bonds with no stored duration: derive it from the maturity date.** A bill uses its time to maturity, a coupon bond a standard approximation; a bond with no maturity date is left out and counted as unmodelled. Rejected: the silent five-year default.
- **Rate shock, bond funds: modelled like bonds, five-year default, noted on the card.** A fund's real duration is used when known. The preset scenarios change as a result, which the user accepted. Deferred: a per-category duration table.

## 2026-10-06 — Rulings on four more QA findings (sixth batch, including the last high)

- **Release-time slot guard on vendor rows with no slot: closed by design.** A wrong-side time is refused when the vendor gave a slot. A row with no slot has no evidence to contradict, and since the display-only earnings-time ruling it no longer shows a definite time. Rejected: an advisory warning driven by the display estimate.
- **Monthly snapshot import: a whole-account monthly return above 100 percent is excluded.** The preview skips the row and says the field is a decimal, so a typed percent cannot import as a huge month; a genuine case is imported by editing the file. Considered and set aside: confirm-to-proceed, since a real one is possible for a small options-heavy account. A date that is not a month-end gets a warning only. The change is confined to import validation.
- **Recap sent on a row later superseded: the archive marks it.** The email shows a superseded chip with a link to the real print's email, and the send path is checked to confirm it refuses a superseded row. Nothing is deleted.
- **Broker account page: a cash line in the holdings footer.** A single-account page shows a market-value total and a cash line with its date, so positions plus cash equals the chart total. On live-data days the line says cash is a timing estimate. Rejected: a synthetic cash holding.

## 2026-10-06 — Scenario option repricing: the four design rulings

Spec: `docs/superpowers/specs/2026-10-06-scenario-option-repricing-design.md`.

- **Volatility source:** solved from the contract's own last price; the broker's figure for the underlying second; otherwise the option is unmodelled. The source is shown per option.
- **Volatility under a shock:** the user sets it with a slider on custom scenarios (points, default 0). Presets hold volatility at today's level and say so. No coefficient ties volatility to the market move, because the app stores no volatility history to derive one from.
- **Scope:** presets and custom scenarios together, through one shared function.
- **Options that cannot be repriced:** excluded from the total, shown as not modelled with the reason, and counted. The fixed-elasticity and 30 percent fallbacks leave the scenario path.

## 2026-10-06 — Scenario option repricing: built, and what the build decided

- **Built as specified:** one shared repricing function, both engines, the volatility slider, and not-modelled options listed and counted. The linear elasticity is deleted from the scenario path and a repo test keeps it out.
- **The -100% floor stays (controller ruling during the build, upheld by the final review).** When a contract's quote is stale and sits below exercise value, the volatility comes from the broker's figure and the model's value today is above the quote, so the model change can exceed the quoted value. The row is floored at -100% of the quoted value so a long option's estimated value never goes negative. Cost: such a row caps its loss at the shown position value. It carries the broker-source chip.
- **An unpriced option is named as unpriced.** A contract with no price of its own has an unknown value, so the card says how many have no price instead of counting them into a share that would read 0%.
- **Test 2 of the spec was restated while planning.** The true bound is "shocked value is at least exercise value at the shocked price"; the first wording ignored the premium already in today's price.
- **For the user to rule on later:** a deep in-the-money option quoted at parity with no broker volatility is not modelled (it drops out of the total and is listed); and a collapsed card shows its total with no hint that options were left out (the count appears when the card is expanded).

## 2026-10-07 — Landing PR #100 (nightly fixer built three of the 2026-10-06 high rulings)

- **Landed as written:** the Diagnostics window captions (dates only; no figure moves), the pre-release actual chip (display only; a repo test now limits the helper's importers to app files), and the revive of a superseded hand-entered twin on a date correction.
- **Equity curve landed with a review fix.** Where no daily value exists on a statement date (a weekend or holiday month-end), the start offset is measured from the last value recorded at or before that date, within five calendar days. The fixer's version measured it from the first trading day after the statement, which erased that day's move and spread it across the month, the smoothing the ruling removed.
- **Left for the owner:** what makes a month "too incomplete to plot" (the ruling named the idea, not a threshold), and the pre-release state of a hand-entered actual on a row with no time slot.

## 2026-10-07 — Ruled builds, first wave (rate leg, holdings footers, calendar refresh, sync inputs)

**Owner rulings made during the wave**
- **Bond coupons: broker first, the stored name as backstop.** A name that does not parse cleanly leaves the bond not modelled; the source is shown. In practice the name is the only working source: the broker source is built but left unwired until a contract-details request by contract id is proven on a real session.
- **Two hand-entered rows for one company: for email the earlier date counts.** The later row is ignored for email and marked in the Hub. Considered: holding all email until resolved; the later date; refusing the second row.

**Controller rulings (for the owner to confirm or reverse)**
- **Bond funds means funds.** The duration rule applies to fund-family types only, never to leveraged or inverse funds (an inverse Treasury fund gains on a rate rise), and reaches a fund by its bond fund category when it has no sector. Cost if wrong: a bond ETF the broker still types as a stock gets no rate leg until the sync retypes it.
- **A bond in its last coupon period is modelled without a coupon.** With one payment left its duration is the time to maturity. Rests on coupons being paid at most twice a year; a monthly-pay bond with five months left is overstated by about 0.15 years.
- **Gain % divides by the cost basis of the positions that are in Gain.** A percent over two different sets of positions is not a true figure. Value, Cost Basis and Gain keep their definitions.
- **Cash is not printed when no resolvable snapshot owns it.** The footer says so instead of printing a placeholder zero.
- **Underlying lookups: exactly one match, three definitive failures then a 30-day retry.** A timeout does not count.
- **A past-dated hidden hand-entered row is never revived**, so a finished print is not re-opened.

**Found, not changed (owner questions filed in the TODO)**
- The valuation engine sets cash to a placeholder zero after a snapshot it cannot resolve, until the next resolvable one.
- The custom scenario engine gives a bond fund a market sensitivity of 1.0, and the new rate leg now stacks on it.
- With two hand-entered rows, a print on the later date gets no recap until the earlier row is deleted; the 14-day window chains; pushes and digest lists still use both rows.

## 2026-10-07 — Ruled builds, Codex's branch (transcripts, the Tax Lots page)

- **Transcripts: the two ruled stages became one.** The ruling was a call-date guard first and fiscal-quarter mapping second. The vendor supplies no call date, so the guard cannot exist without the mapping: the print's fiscal quarter (already stored from the earnings calendar) now drives the request, and a call is cached only when it says it is that quarter. Stored rows were never corrupt, so nothing is deleted and the planned purge script was dropped for a read-only audit. Three builds and three reviews: the first two were built by Codex and failed review (a guessed date field; a filing fallback that could not succeed and a guard that accepted silence); the third, by a new builder, passed.
- **A filing is matched to its print by its filing date** (within four days) and stored under the print's key even when its own label differs. A call can never use that exemption.
- **Tax Lots: the broker contract mapper was not changed.** Codex's first build mapped Forex to the broker's cash contract type; the review found that would change what the live sync requests, and it was reverted. Currency conversions are labelled at read time only.
- **For the owner:** currency-conversion sales exist in three IBKR tax years; they leave the 8949 export and appear in the Section 988 block.

## 2026-10-07 — Ruled builds, second wave (Giving, price levels, newsletter enrichment, option sectors, earnings emails, import check)

Six units from the 2026-10-06 rulings. Four were built on Claude's branch and two on Codex's; each was reviewed by an agent that ran the code, fixed and re-reviewed.

**What was ruled and what was built**
- **Giving: confirm the recompute, flag an implausible basis.** Every donation edit that recomputes the tax-lot ledger is refused with HTTP 409 (`ledger_recompute_unacknowledged`) until the request carries `acknowledgeLedgerRecompute: true`. The refusal carries the counts for the confirm text; the result reports what moved, including open lots whose quantity or basis changed. The confirm step also says how many accepted tax years will need broker acceptance again. A donated lot whose basis per share is under 1% of the gift's fair market value (FMV) per share is flagged on its row and left out of the year's Gain avoided, and the header says how many rows were left out. `scripts/repair-donated-lot-basis.ts` corrects a named lot once the true basis is known.
- **Price levels: re-arming is guarded and keeps the record.** Approval and reactivation call one guard (`lib/alerts/arm-guard.ts`). Re-arming a level the price has already crossed answers 409 `would_fire_immediately`, and one outside the scanner's range answers 409 `beyond_scan_range`, unless the request carries `force: true`. The row keeps its last-fired price and date, and the date is shown in Eastern time.
- **Newsletter enrichment: an account-level AI failure does not use up an article's retries.** The Filtered tab has a Retry action on failed rows, Unfilter re-queues a failed row, and `scripts/repair-requeue-failed-enrichment.ts` recovers rows already dropped. The four counting rules are listed below because the builders wrote them.
- **Option sectors: an option stores its underlying's sector.** The copy is stamped `sector_source = 'underlying_inherited'` and is refreshed on every classify run with no AI call. The AI is asked only when the underlying is unknown or has no usable sector. `scripts/repair-option-sectors.ts` resets rows already stored.
- **Earnings emails: the archive marks an email whose calendar entry was later replaced**, on the Emails view and on the security page, with a link to the current entry's email of the same kind when there is one. The ruled check of the send path found a real defect: the finders refused a replaced entry but the send service did not. The send path now refuses inside the slot claim and again after composing, and the morning debrief re-checks its members after composing.
- **Import: a canonical monthly snapshot with a monthly return above 100% in absolute value is excluded at preview**, with a reason that names the decimal convention. A date that is not the last day of its month warns and still imports. Broker activity rows, which store the return as a percent, are untouched.

**Controller rulings (for the owner to confirm or reverse)**
- **Enrichment, the four rules.** (1) Two account-level failures in a row stop the pass; neither is counted. (2) An account-level failure is counted against its article when the provider answered another article in the same pass, before or after it. (3) A rate limit is the exception to rule 2: it is counted only when a LATER article in the same pass gets an answer. (4) Otherwise, alone in the pass or last with nothing proving it, it is never counted, whatever attempts the article already has. The numbering follows the comment on `processUnprocessedArticles` in `lib/gmail/process.ts`. The ruling said only "does not count". Rule 2 exists because one article that always fails this way would otherwise sit in the queue forever. Cost: when an outage begins mid-pass, one healthy article can carry one counted attempt.
- **Enrichment: a rejected or missing API key (HTTP 401 or 403, or no key configured) is treated as account-level.** The ruling named billing, rate limits and outages only.
- **Enrichment: the pass stops after two account-level failures in a row**, so an outage costs two calls per pass instead of the whole batch. No back-off state was added.
- **Enrichment: an out-of-credit reply is recognised by its error type, by HTTP 402, or by one exact phrase in the provider's message.** A reworded message sent as a plain bad request would be counted again. An unrecognised error is counted and logged.
- **Giving: one implausible lot leaves the whole gift out of Gain avoided.** The ruling is worded per lot; a row is the smallest thing the header can leave out. A lot with no shares or a non-numeric basis is also flagged. The flagged row still prints its own basis and gain.
- **Giving: an unacknowledged request is rehearsed, not just refused.** The real change runs inside a transaction that always rolls back, so validation errors come first and only a saveable change gets the prompt. Unlinking an unknown donation now answers 400 where it answered 200.
- **Giving: no cancel and no progress bar once the recompute starts.** The engine runs in one synchronous transaction. The dialog says so before the user confirms.
- **Giving repair script: extra refusal rules the ruling did not state.** It refuses a lot that has sales against it unless the config carries `acknowledgeSalesAffected: true`, and a lot dated on or after the account's first monthly snapshot unless it carries `acknowledgeValuedHistory: true`. It always refuses a move across a corporate action or to a date on or after a sale or gift that used the lot, a bond, a row with fees, and a row that is not a buy, a reinvestment or a transfer in.
- **Levels: Pause is hidden on a never-approved or rejected row; Reactivate shows on every inactive row.** The rule lives in one helper (`lib/levels/action-visibility.ts`).
- **Levels: re-arming a level the scanner ignores skips the guard.** A rejected, pending or expired level becomes active with no 409, and the result says it is not armed.
- **Levels: a forced re-arm of a crossed level is stamped the way a forced approval is**; a clean re-arm clears the stamp. The chat tool's output keys are now `last_fired_at` and `last_fired_price`.
- **Option sectors: `--include-broker` on the repair script, off by default.** A sector stamped by the broker sync is listed as skipped unless the flag is given. Sectors from a file import or the verification sweep can never be reset.
- **Option sectors: held options drive the work list.** For an underlying on the list every option row naming it is written, held or not. An underlying with no held option is not visited; the repair script covers all rows.
- **Earnings: the later of two hand-entered rows is refused on the automatic paths** (sweep and debrief, code `ignored_manual_twin`) **and is still sendable from the two manual buttons.** Which date is right is the owner's call, and a button press on that row is explicit.
- **Earnings: after a replaced member, the debrief retries inside its morning window.** Nothing is sent, the claims are released and the "ran today" stamp is put back, so the next tick tries again.
- **Earnings: the archive link is same-kind only** (a replaced recap never links to a preview) and is found by repeating the reconciler's 14-day cluster rule, pinned to it by a test.
- **Import: the gate needs both the canonical file type and the canonical row source**, so no other source's rows reach it.

**Found, not changed (owner questions filed in the TODO)**
- The cloud Worker can still send a recap for an entry replaced on the Mac after the nightly snapshot.
- The Giving lot drawer's "Suggest highest-gain" still prefers a lot with an implausibly low basis.
- One article that was Unfiltered before this work carries nothing that says why it failed, so the enrichment repair does not select it.

## 2026-10-07 — September 2026 statement import, gifts and lot assignment

Data and docs only; no code changed. Real figures are in the gate reports in the owner's statements folder (`canonical/2026-09/GATES-202609-*.md`) and in a private rehearsal report; nothing here carries a figure.

**What was done**
- **All three accounts imported through the app's import API, after a database backup.** Batches: 220 (IBKR, native parser), 221–224 (Roth), 225–228 (Taxable: the unsettled file first, then main transactions, holdings, prices), 229 undone and replaced by 232 (Taxable monthly snapshot), 230 (the donor-advised fund (DAF) contributions file), 231 (an empty batch from a no-op re-import).
- **Every account's month-end value equals its statement (zero delta).** Every validation gate passed to the penny except one: the Taxable cost-basis spot check could not run, because that statement printed a dash in both cost columns on every row although its cover page says cost basis is included.
- **Estimated closes fell from 11 to 2.** Nine engine-made `RECONCILE_CLOSE` rows were replaced by real September sales. Two remain: one at IBKR that the September statement did not explain, and one known old one in Taxable.
- **Rehearsal on a database copy (nothing live).** The IBKR direction backfill had nothing to do for the September batch. The full tax-lot recompute changed no realized gain in any tax year, and a second run was identical by a `source_key`-keyed digest. The broker reconciliation does not pass: the existing config covers one broker and one year, far more groups fail than match (it appears to include opening trades), and there are no realized-gain figures for the other broker. The broker stamp, and with it the data-confidence cap, stays blocked.

**Owner rulings**
1. **Gifted shares are an external outflow for the monthly return, not an investment loss.** New convention from September 2026. June 2026, which had three stock gifts counted the old way, is not restated (a follow-up).
2. **A live but unpriced option on a statement is included in the holdings file** with its quantity, market value 0 and no price row. A position absent from a statement snapshot is treated as closed by the reconciler, which would mint an estimated close. The "exclude unpriced rows" rule stays for dead rows (rights, escrow, delisted shares).
3. **Missing statement cost basis is filled from the broker's own lot-level cost basis report, never estimated.** The report was dated eight days after month-end, so the rule is strict: fill a row only where the report's lots acquired on or before month-end sum exactly to the month-end quantity, and the report's total quantity equals the month-end quantity plus the lots acquired later. Otherwise the cell stays blank. Most rows were filled. A handful stayed blank: not in the report, the quantity test failed, or the report prints no cost for a short or a non-covered position. Cross-check: almost all unchanged positions matched the prior month's printed basis to the cent.
4. **Four steps approved and applied on the live database.** (a) Import the DAF file. (b) Link the four September gifts to their share-transfer rows; this stamps the DAF value on the OUT leg, as in earlier months. The new whole-ledger-recompute confirmation answered 409 first and was then acknowledged. (c) Correct the Taxable September return for the gift total. (d) The runbook's last-trading-day fix: one same-day live-feed holdings row, for a position fully sold on the last trading day, was set to zero and valuations were recomputed. The total did not move; the split between cash and holdings changed by exactly that position's value.
5. **Gift lots are assigned from the broker's "gifted shares" lot summary** (per gift: date gifted, date acquired, method, quantity, cost, gift value). After assignment the app's open lots for the three gifted stocks match the broker's remaining lots exactly, by date and quantity.

**Controller choices (for the owner to confirm or reverse)**
- **Ruling 1 is carried by the stored return, not by the flow field.** The snapshot's `deposits_withdrawals` stays cash-only. Daily cash stepping and the Modified Dietz cross-check in `lib/compute/dietz.ts` (ledger cash-flow sum against `deposits_withdrawals`, band `flow-total-mismatch` beyond one dollar) both depend on the existing invariant that this field never contains in-kind flows. The stored `twr` (time-weighted return, TWR) is a Modified Dietz figure with each gift as a dated outflow.
- **`investment_gain` is stored with gifts excluded.** So in a gift month `total_value − starting_value − deposits_withdrawals` does not equal `investment_gain`, on purpose. Cost if wrong: any reader that rebuilds the gain from the other three fields disagrees with the stored one in a gift month.
- **Two earlier gifts of one stock had each other's lots in the app** (totals right, per-gift basis swapped). They were corrected to match the broker's summary. The ruling covered September's gifts; this fix reached back to earlier ones.

**Reference facts learned**
- **The DAF values a stock gift at the mean of the day's high and low on the receipt date.** Checked against broker daily bars: all four gifts matched to the cent. The broker's gifted summary uses the same method. The transcription's first stand-in, the day's close, differs by up to a few percent. The DAF value is the authority for the OUT leg's amount. The receipt date equalled the broker's journal date (no transfer lag).
- **A re-import of an already-imported monthly snapshot is skipped as a duplicate even when its figures changed.** To correct one, undo that batch through the app's two-step undo (`DELETE /api/import?batchId=N` returns a confirm token; repeat with `&confirm=TOKEN`; a recovery manifest is written to `data/undo-recovery/` first), then re-import.
- **The broker's gifted-summary PDF scrambles digits in extracted text** (its font maps each digit to another glyph). Decode by anchoring on known values (gift quantities and dates) and prove the result with per-share cost ties, or read the figures from a rendered image. Never trust the raw extracted digits.
- **The broker did not follow its stated default method (minimum tax) for one stock's gifts.** One gift was recorded as first-in-first-out, and one gifted lot was short term. For short-term shares the charitable deduction is normally limited to basis; the owner is to confirm with a tax preparer. The Giving page shows the DAF's market value for all gifts.
- **Do not run `scripts/assign-donation-lots-by-method.ts --apply`.** It has no database-path override, and its plan would have put two gifts on one lot beyond that lot's size. Assign from the broker's gifted summary instead.
- **The quarter-to-date statement's own net-flow figure did not reconcile to either gift valuation** (a few thousand dollars off). It is descriptive and nothing imports it. Unexplained.
- **The first gift-valuation stand-in came from the IBKR connector's daily bars**, because the local price tables had no bar for those dates for those symbols. The DAF value replaced it at linking.
- **The implausibly small basis on one donated lot (the second-wave Giving finding) cannot be settled by the broker**, which lists the position as non-covered with no date or cost. The app's figure came from a venture fund's early tax estimate and may be correct carryover basis. The fund's final Schedule K-1 would settle it; `scripts/repair-donated-lot-basis.ts` can apply the figure then. **Settled the same evening:** the owner supplied the final K-1; its property-distribution line equals the stored lots' total to the dollar and its tax-basis capital account is consistent with it, so the small basis is correct and no repair applies. The under-1% flag is a false positive for these gifts (owner decision pending on a "basis verified" marker).
- **First comparison of the app's open lots against a broker lot report (Taxable, about 120 positions):** roughly seven in ten match on quantity and cost to the cent, about two in ten on quantity only, a few differ in quantity, and a few exist on one side only. The causes are listed as follow-ups in the TODO.
- **After-commit state:** all three accounts equal their statements; no negative daily valuations; the statement-return audit reports FAIL only on five old months (2023 to early 2025) that predate this session; September rows land in the same bands as August (not comparable / insufficient).

## 2026-10-07 — Giving: a donated lot's basis can be marked verified

**Why.** The under-1% rule flagged several gifts drawn from lots whose very small basis turned out to be correct (confirmed against the fund's final partnership tax form: its property-distribution line equals the stored lots' total). The flag was right to ask; there was no way to record the answer, so those gifts stayed out of "Gain avoided".

**Owner decision (2026-10-07).** Add a per-lot "basis verified" marker with a source note. The owner approved the design and the migration text before the build.

**What was built.**
- Table `lot_basis_verifications` (migration 095), keyed by the lot's acquisition transaction, with a required source note and a snapshot of the lot's cost basis and quantity acquired at the moment of verification.
- One reader, `donatedLotBasisState` (`lib/queries/giving-view.ts`), returns `plausible`, `implausible`, `verified` or `verified-stale`. The row chip, the row's left-out flag, the year total and the left-out count all come from it. A gift row is left out when any of its lots is `implausible` or `verified-stale`.
- The marker is a claim about specific figures. If the lot's cost basis or quantity acquired later differs from the snapshot (a repair, a price or fee change, an option-premium rollover, a split), it reads `verified-stale`, the row is left out again, and the owner verifies again.
- Marking and undoing change no tax input and trigger no recompute, so these two routes need no ledger-recompute acknowledgement. Marking is refused while the ledger waits on a recompute.
- Mutations in `lib/mutations/lot-basis-verifications.ts`; routes `POST` and `DELETE /api/donations/lots/[acquisitionTransactionId]/basis-verified`.

**Controller choices for the owner to confirm.**
- One marker covers every gift, past and future, drawn from that lot.
- A split makes the marker stale (quantity acquired changes); it costs one re-mark and errs safe.
- The source note is masked in privacy mode.
- An import-batch undo that removes the purchase row removes the marker; a later restore brings the lot back unverified.
- A marker survives a gift being unassigned and applies again on reassignment if the snapshot still matches.

**Review.** Independent review that ran the code found the first build snapshotted the purchase row's amount, not the lot's basis, so a real basis change could leave the marker in place. That came from the controller's brief, not the builder. Fixed and re-reviewed; browser-checked on a sandbox copy.

## 2026-10-07 (evening) — Overnight Claude + Codex sprint, first landing

Forty-seven commits on branch `claude/sprint-2026-10-07` (`49af56e1` to `06cd4a3a`). This entry records the authority the owner gave, what the two agents decided under it, and what was left for the owner. Direction-only; no figure appears here.

**The authority the owner gave**
- **Approval scope, in the owner's words (about 18:58 Eastern time, ET):**

  > "give you the authority to make decisions on your own for the stuff we have in the backlog. For the next 12 or so hours, I want you and Codex to pair code a sprint, fixing and closing as many issues as you could. Start with the stuff that normally would not require a decision from me, and when you finish all that, move up to ones that, until now, required a decision. Go ahead with your recommended decision, which is what I normally choose anyway. If you feel like you're unsure, then get a second opinion from Codex. If you feel like it'll significantly change the direction of the app, then skip those decisions and cue them up for me in the morning. … The goal is to not get stuck, skip and move on if you get stuck, and let's get the app back to par, clean, working, not full of bugs."

- **Approved earlier the same evening:** the cloud Worker's replaced-entry gap is fixed by option 2 (ship the replaced-entry ids through the armed-events delta), with two design calls: the Worker's marking is one-way, and a replacement entry created after the nightly snapshot gets no cloud recap.
- **Four authority answers (asked once, about 19:03 ET):**
  1. **Shipping.** Merge, push and deploy each reviewed wave with `npm run deploy`. No deploy between 01:30 and 04:30 ET (the nightly QA chain runs then).
  2. **Live data.** Rehearsed repairs are allowed (backup, rehearsal on a copy, identical second run). Claude's own limit on top: tax-lot and ledger repairs stay held for the owner.
  3. **Cloudflare Worker.** May be deployed after review. Worker first, then the Mac.
  4. **Nightly QA.** Tonight's fix step is paused; the sweep still runs. Done as `49af56e1` (`qa/deep-qa-config.json`, fixer off). It must be turned back on at the sprint's closeout.
- **Held for the owner by the game plan, never built tonight:** anything that changes the app's direction, anything that needs an owner document, and historical production-data repairs.

**Decisions taken under that authority (for the owner to confirm or reverse)**
- **Price levels: "alerted today" and the Mac's once-a-day guard use the Eastern day** (`9dbff37a`). They used the UTC day, so an evening alert stopped counting as today in the Eastern evening. One function serves the chip, the reactivate result and the scanner's guard, so all three moved together. Codex disagreed on one point: the Worker keeps its own 24-hour guard, so the two sides can now disagree (see Queued).
- **Research: the held-name relevance guard also protects short positions and the underlyings of live options** (`10a7f157`). An article about such a name was being filtered as off-topic. Cost: more articles can reach the digest's input. Codex agreed. Its review also found the guard missed option rows that store no underlying; fixed in `cd3ac4e2`.
- **Option sectors: an AI miss is remembered and asked again after 30 days** (`10a7f157`). The miss cost one AI question on every sync. The 30 days is the builder's number. Codex agreed: a permanent "never ask" would freeze a miss after the data improves.
- **Earnings prepare steps: a row that hit the attempt cap without ever storing a fingerprint revives once** (`06f30efb`). Before, it could never revive. The reset stores the real fingerprint, so a second revival needs a real change of inputs; a done row is never re-run on this rule. Codex agreed.
- **Worker replaced-entry fix: option 2 with one-way marking, and deleted entries carried the same way** (`074b7d4a`, `877a7489`). Option 2 and one-way marking are the owner's ruling. The second commit extends it: an entry replaced by deletion could never be listed, so the payload also carries removed entries and the Worker treats them like replaced ones. That came from the independent review of the first commit. Codex built both; the extension was not put to Codex as a decision.
- **Analysis: the credit rating view is hidden until a holding carries a rating** (`5f5ba9ef`). This is the ruled option; no rating is derived for Treasuries. Codex's review of the range raised no objection to the choice.
- **Earnings email viewer: a click into the email hands focus back to the dialog, so Escape works** (`c457ae35`). Cost: keyboard scrolling and copy inside the email frame. This was the written recommendation. Not put to Codex as a decision; its review found no defect in the masked body or the focus handling.
- **Bogeys: an empty bogey write never erases stored figures** (`027864ce`). A bogey row with every field empty is not stored and does not count as coverage. The builder first made an empty write over an existing row delete it; the orchestrator overrode that, and the stored figures are left alone. Not put to Codex.
- **Data-confidence popover under privacy mode: account names and dates stay readable; counts, tickers and amounts mask** (`5f1063e4`). Privacy mode had blanked the whole popover, guidance included. Not put to Codex.
- **Trade reviews count round trips everywhere, and a saved review whose count differs from the ledger says so** (`9d9d89b5`). The month picker counted closing legs while the card counted round trips. A mismatched saved review shows both numbers and offers Regenerate; saved prose is never rewritten. Not put to Codex.
- **Chat: `query_holdings` returns shorts, with signed values** (`bd3e6fc4`, `06cd4a3a`). Codex built the first half (rank by gross exposure so the row cap no longer drops every short). The independent review of that unit found the tool still returned no shorts; the second commit fixed it. Not put to Codex as a decision.
- **Accounts: a second reconciliation checkpoint for the same account and date is refused unless the request is an explicit Replace naming that row** (`3777bfc1`). The write was a silent replace. Codex's review confirmed the guard and found the route accepted invalid values; fixed in `125b7103`.
- **Notes: the editor can change a note's type and its security** (`a561c67d`, `d7e8be0a`). The save route ignored both fields. Not put to Codex.

**Queued for the owner**
- **Worker level-scan guard.** Claude moved the Mac to the Eastern day and left the Worker's 24-hour guard alone. Codex wants the Worker aligned: put `triggered_at` in the snapshot, skip when the last fire was on the current Eastern day, and expire the cloud marker at Eastern midnight. Its concrete failure: a level that crosses again on the next Eastern day, but within 24 hours of the Worker's last alert, can be held back in the cloud while the Mac would allow it. Codex judged it not unsafe for the night while the Mac is the sender.
- **Equity curve 30% spread test.** Claude wanted it dropped (a deposit can trip it) and sparse runs captioned. Codex called that a direction change: a caption does not replace a check for bad daily data. The test was restored as it was (`0fc4c440`); the range-scoped caption and the sparse-run caption stay.
- **The measured consequence of one-way marking.** A company whose entry is replaced by a new, unarmed row after the nightly snapshot gets no cloud email until the next snapshot. This was approved in principle. The reviewer measured that confirming a date by hand on print day triggers it.
- **Greeks rows priced at the assumed default volatility still feed the tile totals.** They are marked on the card, not removed (`84307305`). Not put to Codex.
- **Early-close market days.** The live or stale label and the market snapshot treat every trading day as closing at the normal time. Codex's review confirmed this as a low defect. Claude held it: the fix needs a verified exchange calendar, and none is stored.
- **Data-confidence Holdings score is weakest-link.** One cash or bond row carried from an older statement sets the whole dimension. The popover now names the stale positions; scoring was left alone (`5f1063e4`). Not put to Codex.
- **`data_quality` still counts tombstones in its all-rows basis.** The holdings counts no longer include closed positions; the value math and the label were not changed (`17e9c5b6`). Not put to Codex.
- **The significant-moves engine evaluates closed positions.** The card's states were fixed; the engine was not. A fix changes the engine and its Worker mirror together. Not put to Codex.
- **Sector-classify freshness has no timestamp to show.** The trust strip's cell was really the date factor ratings last changed and is relabelled so (`3bb735a0`). Showing when sectors were last classified needs a stored time. Not put to Codex.

**Method**
- Work was split into units with disjoint file sets. Claude sub-agents and Codex built them side by side in one sibling worktree. Builders never wrote git; the orchestrator read each diff, re-ran its tests and committed by path.
- Codex reviewed Claude's committed work, read-only, without running the suite. An agent that ran the code reviewed each unit Codex built. Review findings were fixed before landing (`0fc4c440`, `cd3ac4e2`, `125b7103`, `877a7489`, `06cd4a3a`).
- Second opinions followed one rule: Claude recommends; if Codex agrees, build; if either calls it a direction change, or the two stay split, it goes to the owner with both views.
- **Most units were NOT checked in a browser by their builders.** Their evidence is tests and source checks. Treat any screen change in this landing as unverified on screen until a browser pass says otherwise.
- One process lesson: two git commands run at once in the shared worktree collided on the index lock and dropped a commit, which was redone. Git commands in a shared worktree run one at a time.

## 2026-10-07 (night) — Overnight sprint, the rest of the night: three pull requests, nothing merged

This entry continues the evening entry above and uses the same authority. It covers everything built after that entry was written. Direction-only; no figure appears here.

**Where the work sits**
- Four stacked pull requests (PRs) are open. None is merged. Merge order: #101, #102, #103, #104.
  - **#101**: the first landing, 76 commits, about 300 QA (quality assurance) findings. The evening entry describes its first 47 commits; the first group below covers the other 29.
  - **#102**: 26 commits, 53 findings (`91f9a646` to `6fe18aa0`).
  - **#103**: 10 commits, 11 findings (`3c9a0f34` to `d01046c5`).
  - **#104**: the last wave and these docs (`3a444f9f` onward). The research sync names which account-level failure stopped a pass (attempt counting unchanged). An active, approved, expired level shows "Expired — no longer watched" in place of Pause, from the scanner's own rule. A factor narrative names its benchmark only when the stored fingerprint proves it; a drifted one names none, because that would need a stored column. The suggested-level prompt asks only for the rationale. The bogey upload returns the matched event's date. The archived recap banner reads its time from the stored snapshot. **Interim honesty fixes** for five findings whose real fix is the owner's decision (labels and one refusal only; the findings stay open): the IBKR line names the session it shows; the portfolio strip says when Vanguard holdings are older than the headline date; an out-of-week ticker links to its week; a sector shock names the funds it could not look through; a reconciliation checkpoint dated in the future is refused. The "Entered by you" chip was seen and clicked in a browser at the end of the night.
- **Claude could not merge to `main` or apply live repairs.** The permission system blocked both, so both are owner actions. Nothing is deployed, neither the Cloudflare Worker nor the Mac app.
- **The nightly fixer pause is not on `main`.** It is committed on the sprint branches only, so tonight's fix step may still run. It must be turned back on after the merge.
- **QA ledger:** 457 findings open at the start of the session, 95 open now. Rows fixed tonight are stamped `pr-open` against the three pull requests. The 95 that remain are held classes (direction, send path, tax engine, data repair); Codex also judged 14 of them already fixed by code and waiting for the nightly sweep to confirm.

**Decisions taken (for the owner to confirm or reverse).** Each was the written recommendation unless it says otherwise.

*In #101, after the evening entry was written*
- **Accounts: option trade chips take the buy and sell colours; an option row shows its contract, not its underlying's name** (`66e3fde6`). The name is a display fallback built from the symbol; stored names are unchanged.
- **Analysis: the curve caption says where the return window ends; the custom scenario form refuses absurd inputs** (`06aff422`). The curve itself is unchanged.
- **Navigation and Import: the phone's Research tab opens Feeds; the phone drawer gets a theme row and a data-health link; pages get their own tab titles; Undo says how to restore and sits beside the file name** (`6f0cd1e4`, titles finished in `637971a0`).
- **Charts: same-day trades share one marker; level lines lose their axis pill; expired contracts leave the picker** (`9e56e2d6`). Reason: each was hiding or covering real information.
- **Notes and documents: an earnings note needs a security; an AI refusal is never stored as a document's text** (`8f1427cc`). Cost: a refused forwarded link takes the existing page-fetch fallback, one more automatic extraction call. The one stored refusal row is not repaired.
- **Week-ahead and bogeys: a past event with no actual says so; a date conflict can be settled on the card; a typed actual far from consensus asks "Save anyway?"** (`336b6da7`). Two of these use the browser's own confirm prompt, not the app dialog.
- **Analysis and Data Health: AI narrative cards and the macro themes card generate only on a click; cash-equivalent funds leave a theme's top holdings; never-priced holdings are counted separately; Data Health lists the integrity checks behind the badge** (`1b80a775`). **Visible change:** the cards are empty until clicked, and scenario "live now" badges read the themes cache, so fewer show until themes exist for the week. The Sunday briefing still generates them.
- **Measured, not changed:** the macro themes prompt is cut at a fixed length well below a full week's input, so only about a quarter of the week's articles reach the model and no calendar event or alert does. A test pins the measurement.

*Second-opinion round with Codex (in #102).* Codex answered 38 questions: agree on 9, direction change on 28, already overtaken on 1. The agreed ones were built.
- **Tax lots: a short sale's day count reads "short sale, covered", not "short"** (`03e26905`). Label only; the stored sign and the long-term decision are untouched.
- **Equity curve: the horizontal axis is time** (`80938e67`). Points were spaced evenly by index, so years of monthly points looked flat beside months of daily points. No value changes.
- **Options: a share hedges one protective put, not two** (`609d28e0`, fixed further in `513a95f9`). Puts take shares once, highest strike first.
- **Accounts: the holdings footer's gain percent divides by gross basis** (`3f1e190a`). A short's negative basis was shrinking the denominator.
- **Valuation: a closed position's leftover row no longer keeps a day from reading live** (`2f300ceb`). Value math is unchanged; stored rows correct on the next valuation recompute. This builds the change that question (q7) of the evening entry asked about; the owner can still reverse it.
- **Trade grades: a stored grade whose entry is after its exit is left out, with a count** (`637971a0`). Stored rows and prose are unchanged.
- **Greeks rows priced at the assumed volatility stay in the tile totals, marked.** Codex agreed; no build. Question (q4) of the evening entry stays the owner's to confirm.
- **Built, then reverted: "one weight per security across Diagnostics"** (`40205f9f`, reverted by `7b9b2238`). See Held.

*Levels, security page and the Earnings Hub (in #102)*
- **A level can be edited** (`91f9a646`). An edit keeps the review status, active flag and last-fired record, so it cannot approve or re-arm a level; a price change on an armed level goes through the existing arm guard.
- **The security page explains what it cannot show** (`91f9a646`): an unknown basis quotes what the open lots carry without adopting it; a short position over long open lots says the two disagree; an expired option still on a snapshot says it awaits a statement; an option's page shows its underlying's transcripts; the two 52-week ranges come from one reader.
- **Earnings Hub: ARMED marks only the armed print; a slot that contradicts its time is flagged; the header link reads "Email archive"; the time editor says a time applies to every print of the symbol and that Save replaces the note** (`227535a7`). Display only; no gate or push rule changed. Keeping the note on Save is not built.
- **Chat panel layout on a phone** (`c88e73ae`). Chat is a protected area. The chat wiring is byte-identical, pinned by a hash test; only layout and focus handling changed. The owner should confirm this one in particular.
- **Owner-ruled, built by Codex:** cash-deploy proposals add up to the cash asked for and a what-if oversell is refused out loud (`d10381b7`, `513a95f9`); Recompute shows what would change before it changes anything (`472f1369`).

*Tax lots page*
- **The security filter is disclosed on the Tax Report card, not applied to it** (`ea3d3708`). The report and its exports stay whole-account; a filtered tax report would be easy to file by mistake.
- **Open-lot Cost/Share carries its unit** (per contract multiplier, per 100 face). Label only.
- **The pending-statement explanation is visible text, with a link that narrows only the Open Lots table.**
- **The Recompute preview groups by the year of the sale; open lots sit under no year; the preview has a Cancel** (`c8750818`, `062e25cd`). One basis per row, so a lot bought in one year and sold in the next appears once.
- **Lot counts are masked and the pending line keeps one noun** (`b44788b2`), so a masked count cannot leak through a plural.

*Digest preview* (`d86b45d7`)
- **Preview only; the send path is untouched.** The Structured tab announces its AI wait, the tab the reader chose is kept, a synthesis fallback shows a banner, and the empty state names its window in Eastern time.

*Plaid and notes* (`6249d3bf`, `c8750818`)
- **The Plaid sync says why it did not run; closing Plaid Link without an error is not an error.**
- **No purge and no classification were added to the Plaid path.** The two purges are unscoped deletes. A "what must not change" test showed they removed statement rows, so they were not wired into the daily sync. See Queued.
- **A draft left in the notes overlay can be recovered or discarded from the Notes page.**

*Trade review and chat* (`2a021219`, `b44788b2`)
- **A trade whose exit is older than the broker can supply is graded without a price range**, not re-requested on every run. Each security is requested at most once per generation.
- **Escape leaves the chat open while a dialog is open.**

*Calendar: hand-entered rows and the chip* (`d2b34568`)
- **A sync never marks a hand-entered earnings row as confirmed.** This builds the owner's 2026-09-14 ruling. The lock reads the row's source, so an unconfirmed row still wins. Only the confirm-date route writes a confirmation. A hidden hand-entered row keeps a real confirmation.
- **Such a row gets an "Entered by you" chip that opens the date editor.** This finding was not ruled. It was built because the first fix removed the only way to reach the editor for those rows, so the two had to land together.

*Today* (`a07df472`, `d01046c5`)
- **The releases block says how many more are hidden and links to the calendar.**
- **A bogey upload names where its match landed; an empty bogey cell is a plain dash under privacy.** A real figure stays masked.

*Analysis labels* (`b43397d2`)
- **Labels only; no number, weight, denominator or query changed.** The coverage card says what it measures, which is why it can disagree with the tilts. The drill-down title masks its count. The Defense "Protects" column reads as words.

*Accounts* (`076ad644`)
- **The holdings table says when columns are hidden to the right**, with a button that scrolls to them.

*Levels currency* (`3c9a0f34`)
- **A level price on a non-USD security carries its own currency.** The price is native and is labelled, never converted; distance compares native with native. The suggestion prompt names the currency. The email composers were left alone (see Queued).

*Giving link stamp* (`eee42788`)
- **Confirming a zero-amount gift pair stamps the leg from the gift's recorded fair value**, under the same guards as the repair script, inside the rehearsed transaction. **This writes a transaction amount on an acknowledged click; the owner should confirm it.**
- **The lot-assignment scripts need an acknowledgement to write.**

*Cash-equivalent lists* (`b0e6dbf2`)
- **Five hand-rolled money-market lists now read the one predicate.** A SQL twin sits beside it and is parity-tested. The two live-sync sites use the type signal only, so a fund labelled cash-equivalent by category still gets a contract id and prices.

*Bars* (`2835890e`, `d01046c5`)
- **The benchmark fallback reads priced bars only** and never splices statement prices into a series that has bars.
- **The Charts default prefers a holding with fresh bars, then one with any bars**, so it never opens empty when a chart exists.

*Transcript quota* (`6fe18aa0`)
- **The transcript vendor's daily request limit is counted per Eastern day in the settings table** and checked before each call. A failed call still counts.

**Held (not in any pull request)**
- **Giving: split-adjusted display.** Two attempts; still wrong for a manual-mode split dated before the gift and for a lot opened by a trade that both opens and closes. A reviewer running the real engine caught both; the builder's hand-seeded test had passed. The same patch carries "suggest highest-gain skips implausible lots". Held patch saved outside the repo.
- **"One weight per security across Diagnostics".** Built and reverted. With a short in the book the shared gross denominator leaked into factor tilts, each position's share of volatility and the Defense share of book, none of it declared. A long-only book was unchanged.
- **International-exposure scale.** The write-time half would store a different label from the one stored today, and the scenario recipes score those two labels differently, so new classifications would silently change scenario figures. Held patch saved outside the repo.
- **Held classes, by rule:** anything in the import pipeline or the chat route (protected), every automatic-email composer and send path, the tax-lot engine, and stored-data repairs. Codex's triage of the remaining open rows gives the reason for each.

**Queued for the owner**
1. **Digest preview window.** It does not mirror the sender. Fixing it needs the window rule extracted from the send module with no behaviour change. May that extraction go ahead?
2. **Digest Preview fires an AI call with no warning on the button.** Gate it behind a click, or relabel the button?
3. **Plaid daily sync.** It runs no expired-option or matured-bond purge and no classification. Should the purges be scoped per account and then wired in? Should classification run there, at the cost of an AI call in the morning job?
4. **Live-closed option lots.** A lot closed in a live feed stays open with a market value until a statement arrives. Should the 2026-10-02 statement-only design extend to live-flat options and shorts?
5. **Level prices in the weekly briefing and daily digest emails still print a dollar sign for a non-USD security.** The rows now carry the currency. May the composers (and the Worker mirror, not yet checked) change?
6. **Calendar doubles outside the reconciler window.** Refreshing an old week mints the feed twin again, and a feed row far ahead is outside the window. A fix would hide rows an email finder could pick up. How should those be handled?
7. **Same-date confirmed vendor row against a hand-entered row.** The winner depends on row order today. Which should win?
8. **Diagnostics denominators.** Which denominator should each card use when the book holds a short?
9. **`scripts/finish-donations.ts` bypasses the new acknowledgement** on the assignment script. Close that path?
10. **The two chips for a hand-entered row use two wordings** ("Entered by you" on the Hub, "added by hand" on the week view). Pick one.
11. **The 28 direction-change findings from Codex's second-opinion round** each need a ruling. They are listed in `docs/plans/TODO.md`.
12. **Three rehearsed repairs** are ready to run after the merge (commands in `docs/HANDOFF.md`). Three more scripts are report-only for now; one of them would change which of two rows is canonical for one old print.

**Method and lessons**
- Builders (Claude agents and Codex) worked on disjoint files in one shared worktree and never wrote git. The orchestrator committed by pathspec. Codex reviewed Claude's work; a Claude agent that ran the code reviewed Codex's work. Every blocking review finding was fixed before a branch was pushed.
- **A reviewer that runs the real engine catches what a hand-seeded test passes.** The Giving split display passed its builder's test twice and was wrong both times.
- **A "what must not change" test is worth writing before wiring a delete into a schedule.** It caught the unscoped purge before the daily Plaid sync could run it.
- **A ruled fix can remove a door.** Stopping the sync from stamping hand-entered rows removed the only edit entry point for them. Check what a status was being used for before clearing it.

**Verification at the last tip (`d01046c5`)**
- Type-check clean. Full suite 14,351 passed, 0 failed. Worker suite 647 passed.
- Browser checks on a sandbox copy at desktop and phone width passed with no console errors.
- **Not seen in a browser:** the "Entered by you" chip (the copy had no hand-entered row in the current week).
- **Not run on live data:** all six new repair scripts. Three were rehearsed on a copy (apply, then an identical second run changed nothing).

## 2026-10-08 — Owner rulings on the overnight sprint's queued questions

The owner ruled in session on the questions queued by the 2026-10-07 sprint (the numbered list in the handoff and ids q11 to q25 in the to-do). Direction-only; no figure appears here. Nothing below is built yet unless it says so.

**Confirmed as built**
- **Giving link stamp (q13): keep.** Confirming a zero-amount gift pair writes the leg's amount from the gift's recorded fair value, on an acknowledged click, under the repair script's guards.
- **AI cards generate only on a click (q24): keep.** The cards are empty until clicked; the Sunday briefing still generates themes.
- **The rest of the sprint's decision list in the two 2026-10-07 entries (evening and night): confirmed as built.** Anything that looks wrong in use is a normal bug report.
- **Still open: the phone chat layout.** The owner will look at it on the phone before ruling. Chat is a protected area.

**Ruled, build owed**
- **Hand-entered earnings chip wording (q22): "Entered by you" in both places.** The week view's "added by hand" changes to match the Hub chip.
- **Digest preview window (q11): extract the window rule from the send module**, with no behaviour change and a test pinning the sender's window, so the preview reads the same rule.
- **Digest preview AI call (q12): gate it behind a click.** The preview opens on the non-AI view; synthesis runs only when asked for.
- **Level prices in emails (q16): label the native currency, never convert.** The Mac composers and the Worker mirror change together, parity-tested; Worker deployed first.
- **`scripts/finish-donations.ts` (q21): close the path.** It refuses to write without the same acknowledgement the assignment script needs.
- **Confirming a date from a conflict popover (q23): keep a typed clock time.** Confirming changes the date only; the slot is stored in its normal upper-case form.
- **A confirmed vendor row and a hand-entered row on the same date (q18): the hand-entered row wins.** The result must not depend on row order.
- **Plaid daily sync (q14): scoped purges only.** Scope the expired-option and matured-bond purges to the synced account, prove by test that statement rows are untouched, then wire them in. No classification on that path, so the morning job makes no AI call.
- **A lot closed in a live feed (q15): pending statement, no value.** Extend the 2026-10-02 design to live-flat options and shorts: shown as pending a statement and not valued; no saved close is written and tax inputs are not touched until a statement confirms.
- **Macro themes prompt (q25): rank the inputs.** Keep the size cap; fill it in priority order: calendar events and alerts first, then articles ranked by relevance to what is held.
- **Worker level-scan guard: align it to the Eastern day.** Carry the last-fired time in the snapshot, skip only when the last fire was on the current Eastern day, and expire the cloud marker at Eastern midnight.
- **Equity curve spread check: keep it and make it flow-aware.** Measure the jump after removing that day's deposits and withdrawals, so real money movement does not trip it.
- **Calendar doubles outside the reconciler window (q17): hide at write, same date only.** When a sync writes a feed row and a hand-entered row already holds that exact symbol and date, the feed row is stored already hidden. A feed row on a different date is left for the reconciler.
- **Diagnostics with a short in the book (q19): name each card's basis.** No figure moves; each card says what its percent is of. Concentration stays on gross weights (2026-09-22 ruling).
- **International-exposure labels (q20): equalise the score, then relabel.** First the scenario recipes read both labels through one mapping that gives today's score, pinned by a test, so no scenario figure moves. Then the held label patch applies.

**Data repair approved**
- **The one old hand-entered and feed earnings pair: rehearse, then apply.** The dry run on 2026-10-08 listed one pair on a past print: the hand-entered row stays and the feed copy is hidden, not deleted. Order: backup, apply on a copy, an identical second run changes nothing, then live.

**Not ruled today**
- The 28 findings Codex called a direction change (grouped in the to-do); the owner chose to rule on these next, before any build.

## 2026-10-08 — Owner rulings on the findings Codex called a direction change

The owner ruled in session on the direction findings from the sprint's second-opinion round. Each bullet names the finding in words; the QA ledger rows carry the detail. Direction-only. Nothing below is built yet. The ledger rows are not yet stamped: the build plan decides which go to the nightly fixer and which are session builds, so the two do not collide.

**Calendar and macro**
- **Two vendors, one print: a real slot beats a default time.** The duplicate check keeps the row that carries an explicit before-open or after-close slot; a vendor's hour-unknown default never outranks it. It corrects itself on the next sync; no row is edited in place.
- **Macro actual on a different basis from its consensus: same-basis rule and a size check.** The lookup must return the actual on the consensus basis; an actual more than ten times both consensus and prior is refused and stored empty with a reason. The one bad row is re-enriched by the owner.
- **One month named twice on macro cards: name the reference month from FRED's observation period,** not from the release date minus a fixed lag.
- **Week-ahead "time unknown": widen the display-only estimate's evidence.** It may also read the earnings history table (still two agreeing prints) and use the hidden same-day twin as a tie-breaker. Never stored; the 2026-10-05 display-only ruling stands.

**Accounts**
- **Reconciliation difference chip: relative tolerance with a floor.** Red above the larger of the flat floor or half a percent of the statement value; amber between a tenth and half a percent; neutral below. One shared helper holds the bands.
- **Checkpoint "Computed" with no valuation on the exact date: nearest prior day, with the source date shown.**

**Analysis**
- **Sector rows held only through funds: the drill-down lists the contributing funds with their slice,** using the same split as the breakdown; the Positions column counts every contributing security. This applies the 2026-09-02 ruling (one attribution rule, one unit for every count).
- **Defense, hedge or bet: a long call with delta of 0.80 or more counts as a share-equivalent core holding;** a put against it is a hedge in every scope. A remaining put and call on one underlying net into one row. The standalone-bets and most-exposed findings are one build.
- **Significant Moves follows the scope selector; the email is unchanged.** The compute takes the selected accounts and its default stays what the email and the Worker use today.
- **Significant Moves day pair: completed sessions only, with disclosure.** A row dated today is ignored until the regular session has closed; the card prints the two days compared and the number of names evaluated. The rule is shared with the market snapshot and Today, and the email follows it.
- **A macro theme that inverts its source: direction check and the excerpt.** A theme whose stated direction contradicts its cited article's summary is dropped before caching, and each theme shows its cited sentence. Build it with the input-ranking ruling above.
- **Performance periods: the view opens on year to date, and one year becomes a true twelve months ending at the last statement anchor.**
- **Geography: keep the vendor buckets and define the three catch-alls in their labels.** No country vocabulary is built. The owner chose this over the recommendation.
- **Analysis scope: remembered for the session only.** A fresh launch still opens on the ruled default.
- **Holdings confidence score: weight by value.** The score reflects how much of the book's value is stale; the popover keeps naming the rows.

**Earnings email**
- **Recap scoreboard actuals: the worksheet or parsed adjusted figure leads, with the vendor figure as a footnote;** with no worksheet figure, the vendor figure shows with a basis label. Mac and Worker change together.
- **Archived recap rebuilt from current data: label now, store later.** The viewer stamps the scoreboard "refreshed after send" whenever its data is newer than the send time. Storing the sent scoreboard needs a migration, shown to the owner first.
- **Recap prose quoting a later price: no web search for a reaction.** With no reaction snapshot the recap says the reaction is not captured yet.

**Today and chat**
- **A position opened today: it contributes close minus cost basis, and is left out when it has no cost basis;** the line marks it as opened today. The chat movers and adds to an existing position follow the same rule.
- **Chat movers, a symbol held long and short: one row per side,** each with its own account and effect.
- **Chat total against the Portfolio strip: chat reads the strip's total** and reports that one date, with a footnote on each account's freshness.
- **An armed Hub row after its print: a read-only record** (window-closed header, the accepted figures, the output buttons), after confirming why the panel had no print to show.

**Research**
- **Feeds articles with empty enrichment: fix the cause, guard the render, then repair.** The cloud write path queues such an article for enrichment; a card with no enrichment never shows a sentiment chip; a rehearsed one-time repair re-enriches the stored rows (paid calls).

**Not ruled**
- The levels "show inactive" finding: the two Codex passes disagree on whether it is already fixed. It needs a look on screen first.
- About 29 lower-priority findings still wait on a decision (`qa/findings/DECISIONS-PENDING.md`).

## 2026-10-08 — Design choices found while mapping the ruled builds to code

Six read-only agents mapped the 2026-10-08 rulings to files. The mapping showed that several rulings rested on a premise the code does not match, or needed one more choice. The owner ruled on each in session. Direction-only.

**Rulings narrowed or changed**
- **Completed sessions only: Significant Moves and the evening email flags only.** The day-pair function is shared with the IBKR line on Today and the chat market snapshot; those two keep the intraday move. The rule is applied by the callers that want it, not inside the shared function.
- **A live-closed option or short as pending: held for a written design.** For a stock the next statement closes the lot; for an option or a short nothing in the engine does, so the lot would read open and valued again once the statement lands. The design must say what ends the pending state and how a short's basis reads. Not in the build plan.
- **Recap scoreboard: the vendor's actual is kept in a new column.** Accepting worksheet figures overwrites the vendor actual today, so there was nothing to footnote. A migration (shown to the owner first) preserves it. The cloud recap gets the basis label only; the snapshot is not extended.
- **International-exposure labels: the relabel stays held.** The held patch stores a label the scenario recipes score higher than today's, so "no scenario figure moves" and "relabel" cannot both hold for new names. Only the safety is built: both labels read through one mapping at today's score, pinned by a test.
- **Plaid purges: the synced account and live-sourced rows only.** An existing test requires statement rows in the synced account to stay untouched, an expired option and a matured bill included. Those rows stay stored; the read side already hides them.
- **Reconciliation chip bands.** Green: matches to the cent. Neutral: under a tenth of a percent of the statement value. Amber: a tenth to half a percent, or over half a percent but under the flat floor. Red: over both the flat floor and half a percent.
- **A real slot beats a default time: the duplicate check only.** The seven read-time pickers that also prefer one vendor, two of them in the Worker, are left alone; they only matter before a reconcile pass or outside its window.
- **Confirming a date from the conflict popover.** The same slot keeps a typed clock time. Picking the other slot is deliberate and moves the time to that slot's default. Slots are stored upper-case; the few stored lower-case rows are left as they are.
- **Fixed performance periods: one, three and five years all end at the last statement anchor** and cover the full span; the headline names the end date. Year to date keeps running to today. The chat tool's one-year window follows the same rule.
- **Deep in-the-money calls as core: only a real delta counts.** A delta computed from the assumed default volatility never makes a call core; the row says why.
- **Holdings confidence by value: the definitions.** Weight is absolute market value, so a short counts by its size. A holding with no price weighs by cost basis; with neither it counts as fully stale at a small fixed weight. An account with no holdings does not affect the score.

**What the mapping found already built**
- Sector rows held only through funds: the breakdown and its drill-down already use the fund split and count contributing funds (built 2026-10-07). The finding was last checked on an older build; re-verify before building anything. Only the separate sector-tilt drill-down is unsplit, by an earlier deliberate choice.
- Performance already opens on year to date.
- The Significant Moves card already prints the two days compared and the evaluated count.
- The email viewer already stamps a reaction captured after sending; the "actual changed after sending" half is missing, and only a hand-entered actual records when it changed.
- The digest preview already opens on a non-AI view and the paid call is a separate request; the modal fires it on open.
- Levels "show inactive": in current source a rejected level cannot be paused or approved from the panel. A rejected level that was already paused shows only "inactive", with its rejected status hidden.

**Facts the builds must respect**
- The macro basis incident's actual came from FRED's own series, not from the AI lookup, so the size check carries the weight and the consensus prompt must be told each release's basis. The Worker also produces macro actuals, so the check is built on both sides.
- The weekly sync overwrites a calendar row's title and raw data, so a refusal reason and a FRED-derived month each need a stored column the sync never touches (one migration).
- The Portfolio strip is itself a per-account blend labelled with its newest date; "chat reads the strip's total" means chat reuses the strip's function.
- The chat market-snapshot tool is not limited to the chat's selected account; rows that carry account, quantity and value need an account filter in the tool, outside the protected chat wiring.
- A feed row stored hidden at write skips the fold that copies the vendor's consensus to the hand-entered row, and nothing outside the reconciler window un-hides it when the hand-entered row is deleted; the build handles both.
- An armed row after its print has no print object because a finished print dated before today is dropped from the status feed on purpose; the read-only record needs its own scoped read, not a wider feed.
- Level currency also reaches the push notifications on both sides, and the number formatter uses the runtime's default locale, so the locale is pinned.

**Order of work**
- Three waves, each on its own branch and pull request: small and safe first; then Analysis and calendar logic; then the Mac-and-Worker and migration items.

## 2026-10-08 (evening) — Wave 1 of the ruled builds merged; two rulings from its review

**Landed.** The owner merged pull request #106 (merge `4f6aa65a`): the eight wave 1 builds, built by parallel builders from a plan reviewed once by Codex, then reviewed by an agent that ran the code. The finished one-off `scripts/finish-donations.ts` was deleted with the owner's approval. Not deployed at the time of writing.

**What the review changed.** A typed earnings time usually sits in `release_time` with a slot word in `event_time`, because the Hub's add form sends the slot; the plan had only protected a clock in `event_time`. The keep rule reads both shapes and never treats a slot's default time as typed. Lesson: before writing a rule about a stored value, check which shape the app's own form writes.

**Ruled by the owner after the review**
- **Confirming a different date from the conflict popover moves the existing hand-entered row to that date.** Today it writes a new hand-entered row on the new date and leaves the old one showing, so the symbol has two hand-entered rows and a typed time is not carried. Build owed (wave 2): one row, moved, with its typed time kept under the same-slot rule.
- **The evening digest sender moves onto the shared window rule** (`resolveDigestSince`). Its own copy falls back to a UTC slice when no digest was ever sent; the shared rule uses the Eastern yesterday. Approved for wave 2 although it is on the send path.

## 2026-10-08 (night) — Second overnight Claude + Codex sprint: the authority

**Approval scope, in the owner's words (about 19:40 Eastern time):**

> "starting now, I want you to go on a fully autonomous sprint together with Codex overnight again. So that includes everything that you planned and more. Don't be afraid to make decisions. Use Codex as a second opinion if you're not sure, but I trust you, and I want to get the app clear. Same thing as last night, but try to go further and make more decisions."

**How Claude reads it.** "Same thing as last night" carries over the four authority answers recorded in the 2026-10-07 evening entry:
1. **Shipping.** Merge, push and deploy each reviewed wave with `npm run deploy`. No deploy between 01:30 and 04:30 Eastern.
2. **Live data.** Rehearsed repairs are allowed (backup, rehearsal on a copy, identical second run). Claude's own limit stays: tax-lot and ledger repairs are held for the owner.
3. **Cloudflare Worker.** May be deployed after review, Worker first, then the Mac.
4. **Nightly QA.** Tonight's fix step is paused (`qa/deep-qa-config.json`, fixer off); the sweep still runs. It must be turned back on at closeout.

**"Go further and make more decisions."** Claude decides open questions on its written recommendation, with a Codex second opinion where it is unsure, including questions that last night were queued as a direction change. Still held for the owner: anything that needs an owner document, historical production-data repairs to the ledger or tax lots, a database migration that rebuilds a table, and the protected areas (import pipeline, chat wiring) beyond tool and query code.

**If the permission system blocks a merge to `main`, a deploy or a live write,** the work ends as stacked pull requests and an owner decision record, as it did last night. It is not routed around.

Decisions taken under this authority are listed in the closeout entry for the sprint.

## 2026-10-08 (night) — Second overnight sprint: what was built and decided

Forty-nine commits, merged to `main` as `f4feed84`. Authority: the entry above ("Second overnight Claude + Codex sprint: the authority"). Direction-only; no figure appears here. Method: units with separate files built side by side by Claude agents (one by Codex) in a sibling worktree; builders never wrote git; the orchestrator re-ran each unit's tests and committed by path. Codex reviewed the work twice and gave one second opinion; two agents that ran the real code reviewed the earnings and the money clusters; a browser agent checked thirteen areas on a sandbox copy. Every blocking finding was fixed before the merge. Full suite at the merge: 15,366 passed, none failed; Worker suite 719 passed; type-check clean on both.

**Owner rulings of 2026-10-08 that are now built**
- The earnings duplicate check keeps the row with a real slot; a hand-entered row wins a same-date tie; a feed row written behind a hand-entered row on the same date is stored hidden; confirming a different date leaves one hand-entered row; the display-only time estimate reads report history and a same-day twin; an armed Hub row after its print shows a read-only record.
- Macro themes rank their inputs, are checked against the article they cite and show the cited sentence. The equity curve check is flow-aware. A deep in-the-money call counts as stock. Significant Moves follows the scope and waits for a completed session. Fixed performance periods end at the last statement. The Holdings confidence score is weighted by value. Each Diagnostics card names its basis; the geography catch-alls are defined; the Analysis scope is remembered for the session.
- The Plaid daily sync purges expired options and matured bonds for its account and live rows only. Today's IBKR line measures quantity opened or added today from its cost. Chat movers are one row per side, the chat total is the strip's, and the chat return tool uses the statement window.
- The digest Preview runs its AI synthesis only on a click and names each tab's cap; the evening sender reads the shared window rule. The email viewer says when actuals were entered after a recap was sent. A checkpoint with no valuation on its date uses the nearest prior day.
- Mac and Worker together (snapshot version 12): level prices keep their currency in emails and pushes; the Worker's once-a-day guard uses the Eastern day.
- Empty-enrichment articles are queued and show no sentiment chip.

**Decisions Claude took under the authority (for the owner to confirm or reverse)**
- **The slot rule also holds after the print.** Without it the winner flipped back to the other vendor when actuals landed. Every same-date row competes.
- **Keeping the slot rule as designed, after a Codex second opinion.** A kept Nasdaq row broke readers that assumed the other vendor always wins: the weekly briefing list, the vendor consensus step (which would have deleted a bogey) and the preview's revenue estimate. Codex compared this with the alternative (the old winner inheriting the slot) and said keep it, with fixes. Built: the briefing lists the canonical row whatever its source (Mac and Worker); the kept row takes the vendor data its hidden twin carries and that copy follows its source; the consensus step reads the hidden vendor twin directly.
- **The email finder drops a preview or recap candidate when any same-company row on that date already has that email.** It closes a duplicate-preview window that opens briefly in each weekly sync. It can only remove candidates.
- **The Worker's fired marker is kept seven days, not expired at Eastern midnight.** The ruling's purpose is the guard, which now reads the day the push went out. The marker is also how the Mac learns of a cloud alert, and the cloud fires when the Mac is down, often overnight. Each earlier unreconciled fire rides along in the marker. A failed push now puts the marker back, and an unreadable marker no longer holds a level.
- **Confirming a different date deletes the emptied duplicate row** once its records are folded onto the kept row; when something is still attached (a preview already sent) the row is kept and the popover says so.
- **A feed row is hidden on update as well as insert, and comes back when the hand-entered row is deleted or moved,** outside the reconciler window too.
- **Macro themes:** the model no longer sees the stored sentiment (so its own read is an independent check); when no theme survives the check nothing is cached and the card says so; events get up to a fifth of the prompt and alerts a twentieth; a citation must name its source kind. Claude did not adopt Codex's suggestion to compare the theme's risk-on or risk-off call with the article: that call is about the market, not the article.
- **No reaction is captured before release plus two hours, on the Mac and the Worker, for every row;** each snapshot records when it was captured; macro rows get one reaction-only retry after the two hours. The finding's stated cause could not be reproduced from the code.
- **Today's line:** a quantity changed since an older snapshot, or after the measured session, is left out and counted, not measured across days.
- **Significant Moves, scoped:** evaluates the current long book; shorts are not evaluated.
- **Performance:** the anchor is the latest statement month-end every account in the scope has; the caption says when that makes the period end early.
- **The basis-difference note on the security page is for stocks and funds only** until the bond and option basis units are checked.
- **Pending QA findings decided on their written recommendation:** one three-day price-freshness window; the "live now" badge is the same at every scope and a theme must agree in direction; a release-time save keeps its note; stored alert advice can be regenerated on a click; a fund takes the five-year bond default only when it really is a bond fund (and then takes the market move if it has equity evidence); an opening short sale reads "Sell to open" (display only); a two-tier notes security picker; Blend in the factor heatmap; the taxable footer's wording on a live day; custom scenario inputs are bounded; the Data Health page shows the score at the top; hand-entered actuals are for earnings only; the two-entry notice counts the entries; an out-of-week add can be undone; the Portfolio strip names its baseline statement; new chat conversations are titled from the first message.
- **A two-line change in the protected chat route** (the title is built by one function). Nothing else in the chat route or component changed.

**Held, not built (each needs the owner)**
- **Migrations (shown to the owner first):** the vendor actual column for the recap scoreboard; a stored reason and reference month for macro actuals; the detection price for a suggested level.
- **A live-closed option or short as pending:** needs the written design.
- **Protected areas:** masking figures in chat titles (the list renders inside the chat component); the failed-chat-turn finding; the import near-miss message.
- **Ledger and data:** retyping stored option trades; re-classifying the one mislabelled fund; the cause behind broker-versus-ledger basis differences.
- **Repair scripts written and NOT run:** empty enrichments, stale alert advice, premature reaction snapshots.
- **Known gaps left open:** the Worker's own email finder has the same duplicate window the Mac's had; the Worker gets no macro reaction when the Mac is down past the retry window; the email composers still print a pending reaction as a percent; a preview already sent stays attached to a moved hand-entered row, so the new date gets no second preview; the recap scoreboard ruling (worksheet figure first) is not built.

**Lessons**
- **A page that every test passes can still crash.** The Data Health page called a function from a client file; the type-check and the whole suite were green and the page showed an error screen. Only the browser pass saw it. A server page that gains a new import from a component file needs a look in a browser.
- **Hand-built test schemas go stale silently.** Two tests with their own cut-down tables failed only in the full suite when a query began reading a real column they lacked. The full suite must run before a merge even when every unit's own tests pass.
- **A ruling about which row wins has readers downstream.** The slot rule was one function; it touched the briefing, a prepare step, two email paths and the Worker. Map who assumes the old winner before changing a winner.
- **Builders must not each run the type-checker.** Sixty-two copies stalled the machine; the orchestrator runs it once per batch.
- **Check the clock; do not estimate it.** The orchestrator reported the time wrongly for part of the night.

## 2026-10-08 (late night) — Second overnight sprint, second half: what was built and decided

The owner said the first half was too little for an all-night sprint, so the sprint went on under the same authority (the "authority" entry above). This half merged as `04d5d787` (49 commits). Method: one read-only triage of every open to-do entry and ledger row against the code (about 105 candidates checked), then builders on separate files in one sibling worktree, each unit committed by the orchestrator after its tests were re-run; one Codex review (no findings), two reviews by agents that ran the code (both "ready", six should-fix items, all fixed before the merge), and a browser pass on a sandbox copy (twelve screens, desktop and phone width, both themes; three small defects, fixed).

**Decisions taken on the recommendation. The owner should confirm or reverse each.**
1. **A pending reaction never prints as a percent** in an email, the briefing, the themes prompt, the chat or a push, on the Mac and in the cloud. A leg captured before its window elapsed is left out; the recap takes its "not captured yet" wording when no leg is measured.
2. **Short lots are signed by their side everywhere the chat reads them**, are never listed as approaching long-term (the engine treats every short close as short-term), and the chat readers now use the same fee-inclusive remaining basis as the Tax Lots page. On a partly closed lot the tool reports the basis of the quantity still open.
3. **"Beat N of 8"** counts the last eight rows that carry an EPS result.
4. **A recap scoreboard prints dashes; a preview keeps its fill-in boxes.** The renderer tells them apart by the scoreboard heading, so rewording that heading needs both composers and the renderer changed together (pinned by tests on both sides).
5. **Evening movers read the current long book; the digest's held list reads the current book including shorts.** A sold name no longer appears.
6. **A level expires at the end of its Eastern day on the Mac**, as it already did in the cloud.
7. **The lot integrity scan compares lots with statement holdings.** A difference seen only in live data is a warning that never caps the score. When the ledger is newer than the statement the lots are rolled back to the statement date and compared; a mismatch there is critical. On a copy of the book: critical hits 12 to 7, the cap still fires.
8. **The Fixed Income card uses the scenario estimator's durations**, marks a derived one as an estimate, and lists a bond it cannot model with no figure. A note whose name says its coupon floats or is index-linked is never given a duration, whatever coupon is stored. Treasury inflation-indexed notes keep their fixed real coupon. An issuer named with the whole word CMS is treated as not modelled (the safe side). On the copy: bonds with a duration 4 to 12, weighted duration down by about a third.
9. **The Giving suggestion puts a lot with an implausible basis last within its holding period**, not last overall: a flagged long-term lot is still suggested ahead of a clean short-term one, because a short-term gift deducts only at cost.
10. **A hand-entered earnings add** that collides with a hidden hand-entered row is refused with a message naming the entry that replaced it (the hidden row is not revived); it hides a showing feed row on the same symbol and date in the same transaction; an edit runs the slot guard with its own acknowledgement.
11. **A feed row on a date the owner removed never wins the duplicate check**, so a refresh no longer brings it back. A hand-entered row is exempt. Read-only check of the live book before landing: no showing row sat on a removed date.
12. **A hand-entered actual on a row with no slot clears "pre-release" at the company's usual side** (display only; the save floor still reads the stored time).
13. **Saving over a web-verified release time asks first** (a named refusal until the request carries an acknowledgement). A web-verified time at or after 17:00 is a suspect call time and is replaced without a question.
14. **An all-empty bogey row does not count on the send paths**, and a row counts for a composer only when that composer prints something from it. The vendor EPS consensus is printed and labelled as the vendor's.
15. **A claim for an event with no calendar row is a plain refusal** (`event_not_found`); a debrief member deleted while the email is composed stops that run.
16. **The digest Preview opens on the Send panel's window** (default "Today's articles"), and the two share one choice.
17. **The transcripts "latest" default** flags a document as the previous print's when a newer print is still waiting for results, and never passes off an older call for a print with no fiscal quarter.
18. **Three files with no importer were deleted** after a whole-repo search of the module path and every exported name: the retired stapled-wrap sender `lib/earnings/wrap-send.ts`, its test, and the unused `MetricCard` component. Recoverable from git.
19. **Three chip tones failed the contrast floor** (green and gold in the light theme, red in both) and are corrected in the chip only; no theme token changed. Chips are one line unless a caller asks for wrapping.
20. **Every question goes through the app dialog** (`useConfirmPrompt`), not a native browser prompt, in the conflict marker, the bogeys modal and the live print row.

**Built and deliberately limited.**
- Performance view: the money-weighted return, the risk tiles and the curve read the whole selected scope (every named scope is one account today, so nothing moved on the copy), and the curve starts at the first statement. **No time-weighted return computation was changed.** For a single account whose statements carry a stored monthly return the chain opens on the first day of the month (364 days for a year); otherwise on the prior month-end (365 days). The annualized figure differs by a few basis points. The caption now prints the date the return actually uses. Aligning the two branches is an owner decision because it moves a published figure.
- The read-through builder's consensus order was NOT aligned with the other sites: a test shows aligning would let a revenue figure into the prompt with no consensus to check it against.
- The Electron cookie change (SameSite) was not built: only a packaged-app login can prove it.
- The 8-K exhibit-link fix was not built: it changes which document a print shows and needs a check against a live filing index.

**Held for the owner.**
- **PR #107, three additive migrations** (096 vendor earnings actual kept beside a hand-entered one; 097 macro refusal reason and reference period; 098 detection price on a level narrative). Built, type-checked, reviewed by Codex with its two findings fixed. Not merged. It needs a rebase onto this merge.
- **The written design for a live-closed option or short as pending** (`docs/superpowers/specs/2026-10-08-live-closed-options-shorts-pending-design.md`), with the Codex review folded in and twelve owner questions. Nothing in it is approved.
- **Known limit of the integrity scan:** duplicate rows that are themselves dated after the last statement cannot be told from a real purchase whose sale is not yet imported. It needs a duplicate-row check.
- **Wording:** a vendor-only bogey entry still sits under a heading and footer that say "your curated bogeys". The line itself is labelled as the vendor's.
- **`docs/superpowers/specs/2026-07-05-defense-hedging-tab-design.md` names real tickers and one share count** in a public repo. Rewrite or purge is the owner's call.
- One open short option lot on the book was opened by a row typed as a sell-to-close (ledger data; not touched).
- The second-opinion list from the triage (weekend rows in risk and beta, tilts on the Breakdown universe, a skipped mid-series anchor, early-close days, and others) is unchanged and in the to-do entry.

**Not seen in a browser** (the sandbox had no earnings rows this week): the Hub date-chip popover and its new ask-first dialog, the conflict lock dialog, the bogeys modal dialogs, reconciliation chips, a "not modelled" duration, the digest catch-up banner, a level result in the command palette (the palette shows securities only).

**Lessons.**
- A shared base-class change (one-line chips) removed a deliberate exception elsewhere; only a test in another file caught it. A base change needs a search for callers that override it.
- A reviewer that ran the code found three real holes that a reading review (Codex, no findings) did not: the scan going blind after one later trade, a stored coupon bypassing the name guard, and chat figures that shared a sign but not a basis.
- "Claims X is included" and "prints X" must come from one list. Two separate checks drifted the same night they were written.
- The clock was mis-stated to the owner twice in one night from estimates. Run `date`.

## 2026-10-08 (toward midnight) — Second overnight sprint, third wave

Thirteen more commits under the same authority, merged the same night. One Codex review (one medium finding, held, see below), one review by an agent that ran the code ("ready"; its small items fixed before the merge), a browser pass on a sandbox copy (one phone layout defect, fixed). The QA ledger was also stamped: open rows 102 to 40 (62 marked fixed with their commit, 15 annotated and left open because stored data or a held piece remains).

**Decisions taken. The owner should confirm or reverse each.**
1. **A manual or nudge Send on the later of two hand-entered earnings entries is refused**, with a message naming the earlier date (Codex's second opinion backed this; it was the only undecided item it would build). Consequence to know: once a second hand-entered entry exists for a company, the automatic path sends no recap for the later one and says nothing; the reason shows only on a manual press. One constant in `lib/earnings/send-service.ts` reverses it.
2. **In chat, an account name resolves as an exact name, then a scope word the way the dashboard reads it, then a substring only when it matches one account; anything else is an error listing the valid names.** Before, the word "vanguard" answered with the Roth account. Each scope word covers one account on the live book today (checked read-only), so no tool errors now.
3. **Evening movers and the Significant Moves card use the cloud's security types** (stock, ETF, mutual fund). An option or bond can no longer be a mover.
4. **A vendor-only bogey entry is no longer called the owner's curated bogeys**, on the Mac prompt or in the cloud email. The cloud says "no curated bogeys are shown here", which is true whether none exist or one exists that the cloud cannot show.
5. **A warning lists identical ledger rows dated after the last statement** as a possible duplicate import. It is a question, never a critical hit, never a score cap.
6. **A defined empty account list means no accounts** in the factor and Greeks engines.
7. **The five remaining native browser prompts use the app dialog**, including the Undo question in Import History. Only the question's presentation changed there: same warning text, same undo logic. The import flow is on the do-not-change list, so this one is flagged.
8. The factors page anchors its week-ago comparison on the Eastern day (it was a day late between 20:00 and midnight Eastern).

**Held from this wave.**
- **Codex, medium:** a named scope that matches no account resolves to "every account" (`resolveScope`, documented behaviour, 22 call sites). It cannot happen on a book that has all three scopes. Changing it touches every scope route, so it waits for the owner. The risk engine has the same reading of an empty list.
- **Codex's second opinion on the eighteen undecided items:** hold all but one for the owner. Its list, with a recommended answer per item, is in gitignored `docs/private/sprint-2026-10-08/CODEX-second-opinion-2026-10-08.md`.
- The eight chat tools that read one account at a time return an error for a scope of two or more accounts; widening them needs `accountIds` on their query functions.

**Not seen in a browser:** the rotate-credential dialog (packaged app only), the corporate-action undo dialog (no hand-entered action on file), the vendor-row removal wording and every Hub dialog (no earnings rows this week on the sandbox), the staleness notice.

**Ledger hygiene noticed, not changed:** 491 older rows are marked fixed with no fix commit; two pairs of duplicate ids; nine fix-commit values are free text.

## 2026-10-09 (after midnight) — Second overnight sprint, fourth wave: no real-looking figures in committed docs or tests

Three commits, merged the same night, plus work on the held pull request.

**Built.**
- **Committed documents:** sixteen files had real-looking balances, flows, position sizes and lot figures rewritten to direction-only wording; two plans had real tickers with real-looking sizes swapped for synthetic names. Public market data, clearly synthetic examples and plain counts were left.
- **Committed tests:** 64 test files and 3 fixtures had real-looking position data replaced with invented data (a bond lot, shorts and options on real tickers, a foreign listing and its figures, account snapshots, monthly returns, split fills, a mock statement fixture). Every dependent expected value was recomputed by hand. The assertion count went up, no test was removed, none is skipped. Nothing under the real-data folders was opened: the judgement was by shape.
- **Code:** a defined empty account list means no accounts in the risk path, the concentration universe, the factor heatmap, flows and seam dates (a digest over every reader shows no change for any real scope). The Significant Moves coverage line counts only the types the engine checks.
- **PR #107 (still held, not merged):** brought up to date with `main`; a macro actual never prints as negative zero; a refused macro actual shows a quiet line on its card; the three migrations were rehearsed on a copy of the live database with every check clean (in the pull request description).

**Investigated and not built.** Retiring the "duplicate" of a monthly release that appears on two dates. The stored data shows the source lists more than one real date per month for several monthly releases, some with different actuals, so the rule would delete real scheduled releases and flap between syncs. It needs a per-release decision and a check against the live source.

**For the owner: real-looking data that is still in committed SOURCE files.** These were found by the test sweep and NOT edited, because they are in the protected import pipeline or are live constants in repair scripts. The repository is public.
- `lib/import/parsers/vanguard-export.ts` and `lib/import/parsers/vanguard-cost-basis.ts` hold a full account number as a live lookup key that maps to an account name; `lib/import/parsers/vanguard-pdf.ts` has a comment example whose last digits match it. This is the most serious one. The fix is to move the mapping to a gitignored config or the settings table; it is an edit inside the import pipeline, so it needs the owner's go-ahead, and the number is also in git history.
- `scripts/repair-acats-opening-lots.ts` and `scripts/repair-mistyped-option-legs.ts` hold real lots and option legs as live constants (the project rule says repair constants live in gitignored `data/repair-configs/`); their two test files still mirror them.
- Comment examples with a real ticker and real fill sizes or a real amount: `lib/import/parsers/canonical-csv.ts`, `lib/import/parsers/ibkr-activity.ts`, `scripts/repair-split-basis-audit.ts`, `scripts/repair-buy-sign-post-april.ts`.
- `scripts/generate-pdf-fixture.ts` regenerates the mock statement fixture from a real statement, which would put real figures back into the committed fixture.
- Git history still holds every original figure from the documents and tests rewritten tonight.
- The archived to-do file (`docs/plans/archive/TODO-closed-2026-07-08.md`) is a long narrative of real-data repairs; a pattern sweep will not have caught every prose mention. It probably belongs in the private folder.

## 2026-10-09 (about 01:00) — Second overnight sprint, fifth wave: Eastern dates, contrast from one table, empty account lists

Seven commits. One Codex review (one high finding, answered by deploy timing, see below), one review by an agent that ran the code ("ready", with the same timing condition), a browser pass in both themes (one regression found and fixed).

**Decisions taken. The owner should confirm or reverse each.**
1. **The broker sync and the streaming price flush stamp the Eastern day** on live holdings rows, their source keys, price rows and the live snapshot row. They used the UTC day, so an evening sync wrote tomorrow's date while the snapshot writer and the Web API writer already wrote the Eastern day. All three writers now agree.
   - **DEPLOY RULE for this one change: it must first go live between 00:00 and 20:00 Eastern.** If the new build starts on an evening when the old build has already synced after 20:00, the old tomorrow-dated rows outrank the new rows for that one evening: a sold position still shows, a position opened that evening is hidden, and a level cross is alerted late. It heals at the first sync of the next Eastern day and leaves no wrong stored figure. The switch happens once. A cleanup that would make it safe at any hour is a delete on live data and was not built.
2. **Fifteen other "today" values use the Eastern day**: chart range cut-offs, the risk week-ago comparison, chat tool default windows, the level narrative cache day, the regression lookback, and the level price-freshness window. One visible effect: after 20:00 Eastern a level whose last price is four Eastern days old is now scanned, as it already was during the day. A repo test fails on a new UTC day cut and lists every allowed one with its reason.
3. **Small coloured text on a tint takes its colour from the shared chip table everywhere.** A scan found 145 hand-written pairs in 59 files below 4.5 to 1 in one theme or both; 141 moved, 4 are allowlisted. Only colour classes changed. Visible effect, mostly in the light theme: green, red and gold badge text is darker, and three buttons on Alerts change from emerald to the app's green. It is one commit (`48bc1e1d`) and easy to revert. Two import-screen files had colour classes changed only.
4. **The last series readers treat a defined empty account list as no accounts**, and the Performance view passes its scope straight through. A digest captured before the change still matches, and the reviewer's own comparison against main's code on its own fixture was identical: no figure moves.

**Found by the checks and fixed before the merge.**
- The type-check caught a component that used the colour table without importing it (it would have crashed the Corporate Actions section). Source-scan tests cannot see that; the wave-level type-check and a browser can.
- The browser pass found the chart status strip unreadable on a light page, because it sits inside the always-dark chart module. It now opts in to a dark-module override, pinned by a contrast test.
- The sandbox served a stale stylesheet after a restart until its build cache was cleared. A CSS fix checked in a browser needs the cache cleared first.

**Not edited, for the owner.**
- Five fallback dates inside the import parsers use the UTC day (`lib/import/parsers/ibkr-holdings.ts`, `vanguard-export.ts`, `vanguard-holdings.ts`, `vanguard-cost-basis.ts` twice). Same defect, protected pipeline.
- About 40 SQL fragments still use SQLite's `date('now')`, which is also the UTC day. Not classified yet.
- A live sync replaces a statement holdings row dated the same day (`lib/tws/positions.ts`, on `main` before tonight). The date change extends that to the evening of a statement date.
- Selling more than half the book in one day is never reconciled from live data (the 50% shrink guard, working as designed); it needs a statement.
- Still under the contrast floor and not part of this sweep: text in a faded colour (70 to 80 percent opacity) on Performance, Diagnostics and trade reviews; solid gold buttons with pale text; the 8px letters in the grades bar; the bell count badge, the Cmd+J hint and the nav sub-view markers in the light theme; two solid red destructive buttons; one violet tag.
- The scope resolver still turns a named scope that matches no account into "every account"; about twenty readers and one tombstone cleanup that writes would follow it. No caller passes an empty list today.

## 2026-10-09 (about 02:15) — Second overnight sprint, sixth wave: SQL dates, the last scope readers, the last contrast misses

Eight commits. One Codex review (no production finding; one gap in a guard test, closed), one review by an agent that ran the code ("ready"; it rebuilt main's own queries with a controllable clock and compared them with this branch at five times of day), two browser passes in both themes.

**Decisions taken. The owner should confirm or reverse each.**
1. **Calendar-day comparisons in SQL use the Eastern day** (36 lines in 20 files, one helper, `lib/db/eastern-day-sql.ts`). SQLite's `date('now')` is the UTC day, already tomorrow from 20:00 Eastern. Every effect is in the evening only, and each makes the evening match the daytime:
   - the expired-option and matured-bond purges keep their one-day grace in the evening (main deleted a contract that expired yesterday; nothing is ever deleted earlier than before);
   - a name held only through an option that expires today keeps its earnings coverage until midnight Eastern, so an evening email for it can now go out where it was skipped;
   - a bond maturing today, yesterday's live portfolio value, a three-day-old price and the oldest day of the notes window all behave in the evening as they do in the day.
   The one daytime change: the chat's bond note counted one day short all day; it now says "today", "1 day" or "N days".
2. **An expired option stored in the old compact date format no longer counts as held** for earnings coverage, factor classification or the fund-type sweep, and the purge now removes it on schedule. Before, it compared as live until the calendar year changed. No such row is on the live book (checked read-only), so nothing changes today.
3. **The remaining holdings readers and the orphaned-tombstone cleanup treat a defined empty account list as no accounts.** The cleanup deletes; it could have widened to every account. No caller passes an empty list; the reviewer's comparison against main was byte-identical for every reader and every real scope.
4. **The remaining small text reaches the contrast floor.** Visible changes to look at:
   - **solid gold buttons in the light theme have near-black text** (31 buttons, including the login button; the dark theme is unchanged);
   - red destructive buttons use a fill that passes in both themes, and dim on hover where they brightened;
   - faded status text on Performance, Diagnostics, scenarios and trade reviews is full strength;
   - factor heatmap tags in the light theme take a darker text colour derived from their hue;
   - dim grey text inside the always-dark chart panel is lighter.
   Colour only. Three repo scans now fail on a new miss of these kinds.

**Reported, not changed (protected chat component, `ChatInterface.tsx`).** Each is a one-line change waiting for a go-ahead:
- the Send button is still pale text on gold in the light theme (3.1 to 1): `bg-gold text-canvas` becomes `bg-gold text-ink [[data-theme=dark]_&]:text-canvas`;
- the selected scope pill is 4.2 to 4.4 to 1 in the light theme: its `text-gold-ink` becomes the checked gold ink;
- **the first Tab on a dashboard page lands in the chat box, not on "Skip to main content"**: the chat's scroll-to-bottom on mount (`scrollIntoView`, line 505) moves the browser's tab starting point. Scrolling the message container instead would fix it.

**Found, not fixed.**
- An intermittent rendering mismatch on the Giving page (about one hard load in seven on the dev server): generated element ids differ between server and client. The cause is above the Giving components and was not found; the practical effect is small (labels and inputs stay matched).
- Two Giving year sections share one element id.
- Seven elapsed-time SQL windows compare a stored timestamp without wrapping it in `datetime()`; one is known to let in up to a day extra.
- `scripts/purge-expired-options-once.ts` has the same blind spot for the compact expiry format (operator script).

**Lessons.**
- Two builders sharing a file meant one unit's commit carried a few lines of the other's unfinished work, and for a moment the branch did not build on its own. Commit by file only when one builder owns the file, or wait for both.
- A builder asked to list risky sites for a decision changed them instead. Each change was sound, but the brief should have said "stop and report" as the first line, not the last.
- Colour inside an always-dark panel must be checked separately from the page theme. One measured pass found a regression from the wave before it and twelve older misses.

## 2026-10-09 (about 02:40) — Second overnight sprint, seventh and last wave

Three commits. One Codex review (two findings, both fixed before the merge), the full suite, and a browser check in both themes (no duplicate id, no rendering warning in eight hard reloads, no hovered element under the contrast floor).

**Decisions taken. The owner should confirm or reverse each.**
1. **Time windows compare like with like.** Two windows compared a timestamp stored with a `T` against SQLite's space-separated clock, which let in rows from earlier the same day: press releases for the earnings email prompt, and levels fired inside the weekly briefing window. Both sides now go through `datetime()`. The only effect is that rows outside the window are no longer included. Five more windows on a column already stored in the space form were wrapped the same way and select the same rows. Checked read-only on the live book: no stored value in the three affected tables is unreadable by `datetime()`, so no row disappears.
2. **A compact option expiry (`YYYYMMDD`) is read correctly everywhere**: the expirations list (a live contract in that form was missing from it), the Greeks (it was never expired), the days-to-expiry helper (it threw, which would have crashed that security's page), the one-off purge script, and **the weekly briefing's expiring-options list**. The last one adds a row to an email where it applies; an option that really expires this week belongs in that list. No security on the live book carries the compact form, so nothing changes today.
3. **Giving element ids are built from the year, the gift and the lot.** Two year sections shared one id, and the verify dialog's generated ids intermittently differed between server and client.
4. **A hover never lowers small text under the contrast floor.** Seventy-three hover states faded text or brightened a tint under it; they now underline, take the small-text gold, or dim the fill slightly.

**Guards added tonight** (each fails the suite on a new instance and lists every allowed one with its reason): a UTC day cut in JavaScript; a calendar-day comparison on SQLite's UTC clock; a bare column compared with the current instant; a hand-written option-expiry comparison; a native browser prompt; small coloured text on a tint under 4.5 to 1; faded small text, small plain gold and hand-written solid gold; a dim grey in a dark-panel file; a fade applied to small text; a hover that lowers small text under the floor.

**Still open from this wave.**
- The security page prints a compact expiry as stored (`20261016`), not prettified.
- `scripts/verify-a1-current-prices.ts` and `scripts/verify-a2-combined-positions.ts` compare an expiry by hand (one-off read-only scripts).
- Two Levels panel controls inside the dark chart panel have no hover feedback.
- The selected chat scope pill and the chat Send button remain under the floor in the light theme (protected component; the one-line changes are in the sixth-wave entry).

## 2026-10-09 (about 03:20) — Second overnight sprint, eighth wave and closeout

Six commits. One Codex review (approved, no findings), one review that called the real route behind each converted request ("ready"; its small items fixed before the merge), the full suite, and a read-only audit of the Worker against the night's Mac changes.

**Decisions taken. The owner should confirm or reverse each.**
1. **A failed request says so, and a failed load is not shown as an empty list.** Twenty-six client requests now read their reply through the shared reader, which treats a reply as a failure unless the server says success. A reviewer called each route and fed the real reply in: every success reads as a success and every named refusal still offers its acknowledgement. Two cards (Fixed Income, Options Greeks) showed "No positions" when their load failed; five loads in all now say the load failed. A repo scan fails on a new bare gate, a new empty catch or a newly printed exception, and lists every remaining site with its reason.
2. **The cloud fallback reads every live hand-entered earnings row for the two-entries rule** (snapshot version 13, the optional field `manualEarningsRows`). Before, it saw only rows inside the snapshot's calendar window, so with the Mac asleep it could send a preview and recap the Mac refuses. It honours a row the Mac has since deleted or replaced. **Deploy the Worker before the first version 13 snapshot.**
3. **Cloud evening movers leave out a name whose last two bar dates are not the market's pair** (a fund whose price is not posted yet was compared across different days).
4. A cloud recap road reads a timestamp in either stored form. No current writer stores the other form, so nothing changes today; it is the one change in this wave that is not purely conservative.

**Found by the Worker audit and left for the owner** (each would add sends or change email content, and each needs the Mac to have missed its own send):
- In the cloud, earnings coverage counts long stock only. A name held only through options, or only short, gets no cloud preview, print push or recap. The Mac counts both. This may be intended; it is not written down anywhere.
- The cloud's morning digest keeps snapshot articles by the UTC date they arrived, so mail received between 19:00 and 20:00 Eastern in summer is dropped from it.
- The cloud's evening email can cover articles a cloud-sent morning digest already covered.
- The snapshot loader's comment says "within seven days" but no age check exists; a very old snapshot would still drive cloud level alerts and coverage.

**Correction to an earlier entry.** The fifth-wave entry says five UTC fallback dates sit inside four import parser files. The guard's list has six in five files (`lib/import/parsers/ibkr-activity.ts` as well).

**Still open from this wave.**
- Handlers left on a hand-written reply check because their route answers without the success flag (`{ ok: true }` or a bare object): email recipients, earnings row skip, research documents, settings, and others listed in `tests/repo/honest-mutating-handlers.test.ts`. Converting one without changing its route would show a success as a failure.
- The Alerts page has no error slot: a failed first load leaves empty lists with no failure line. The Levels panel's suggested-levels load fails silently.
- The cloud twin rule cannot hear about a hand-entered row deleted more than fourteen days back or not yet drained from the outbox; the suppression then lasts until the next snapshot.

**Closeout.** The nightly fixer is back on (`qa/deep-qa-config.json`). The handoff is rewritten. The sixth, seventh and eighth waves deploy together after 04:30 Eastern, Worker first.

## 2026-10-09 (about 03:45) — Second overnight sprint, a small ninth wave before the deploy

One commit, found by the final browser check of the finished build. One Codex review, the full suite, and a browser comparison on the sandbox.

**Decision taken. The owner should confirm or reverse it.** The Analysis trust strip judges a bond's duration with the same estimator as the Fixed Income card (`estimateBondRateLeg`): stored, estimated (with what it was derived from) or not modelled (with the reason). Only a bond that cannot be modelled counts as a gap. Before, the card showed an estimated duration for bonds the strip's drawer still listed as having none. On the sandbox copy the two agree bond for bond in every scope.

**Codex's one finding, kept as it is, for the owner to confirm.** The strip still counts a bond the card leaves out: one with no price, or a short one. The two answer different questions. The card lists what it can value; the strip is a coverage readout, and a held bond with no price is the kind of gap it should show. For every bond the card shows, the two agree.

## 2026-10-09 (morning) — Owner rulings on the second overnight sprint; PRs #108 and #109 landed

**Landed first.** Nightly-fixer PRs #108 and #109 (five fixes) merged to `main` after one read-only review that ran the code and a browser pass on a sandbox copy at phone and desktop width. Full suite 16,772 passed. Their follow-ups are in the to-do list.

**Owner rulings (answers to the session's questions, 2026-10-09):**
1. **PR #107 is approved:** the three additive migrations (096 vendor earnings actual, 097 macro refusal reason and reference period, 098 detection price on a suggested-level narrative) and the code that uses them. To land after it is brought up to date with `main` and re-verified.
2. **The visible colour changes in the light theme are kept:** darker badge text from the one checked table, and near-black text on solid gold buttons.
3. **Every other decision the sprint took is confirmed as built:** the entries above dated 2026-10-08 (night) through 2026-10-09 (about 03:45), including the refusal of a manual or nudge Send on the later of two hand-entered earnings entries, the Eastern-day alignment in JavaScript and SQL, the chat account-name resolution, the mover universe, the Fixed Income card's estimator, and the statement-based lot integrity scan. Any one of them can still be reversed later on its own.
4. **Three held items are to be built:**
   - the three one-line edits inside the protected chat component (Send button contrast, scope pill contrast, the first Tab reaching the skip link); no chat wiring change;
   - the account identifier moves out of the two import parser files into a gitignored config, with a synthetic fixture in tests (an edit inside the protected import pipeline, approved for this purpose only; the git-history purge stays a separate step);
   - the cloud fallback's earnings coverage includes a name held only through options or only short, as the Mac's does.

**Still open for the owner** (not asked today): the 2026-10-07 builder rulings, the gift-month convention, the iPhone chat layout, the written design for a live-closed option or short as pending, the scope resolver's "no match means every account" reading, and the real-looking constants in two repair scripts.

## 2026-10-09 (midday) — PR #107 landed; the three held items the owner approved are built

**PR #107 landed** on `main` after being brought up to date: type-check clean on both sides, full suite 17,111 passed, Worker suite 986 passed, production build, the three migrations applied on a sandbox copy of the live database (integrity check ok, no foreign-key violation, every new column empty), and a browser pass over Today, the week-ahead cards, every Alerts tab, the email viewer, a security page, Data Health and Analysis at desktop and phone width with no error. Not seen with data: a refused macro actual, a data-period line, a vendor footnote, the "Detected ... at ..." lead-in (no row on the copy carries one).

**Built under the owner's ruling of this morning (item 4):**
1. **Chat component, three changes.** The Send button takes the checked solid-gold pair; the selected scope pill takes the checked small-text gold; the message list scrolls its own container, so the first Tab on a page reaches "Skip to main content". The chat wiring is unchanged (the `useChat` pin passes as it was); the logic hash pin moved only for the new ref and the scroll line. The guard's exception for the file is removed. Measured in a browser in both themes and at phone width.
2. **Vanguard account numbers are out of the import parsers.** They live in `vanguard-accounts.json` beside the database (gitignored), read only by `lib/import/vanguard-account-names.ts`. A mapped account keeps its name and its source keys, checked against the private file with the real numbers. An unmapped account still imports under the old fallback name and now adds a preview warning showing only its last four digits. A repo guard fails on an account number under `lib/import/`. **The numbers are still in git history**; the purge stays a separate owner step.
3. **The cloud's earnings coverage counts a name held only through options or only short.** Snapshot version 14 adds `earningsHeldSymbols`, built by the reader the Mac's coverage and its three push gates use. The Worker's earnings readers take "held" from it through one function and fall back to `heldSymbols` when the field is absent. `heldSymbols` keeps its meaning for the digest's article context, the evening email, the briefing and newsletter relevance.

**What the owner should know about item 3** (each only when the Mac missed its own send):
- Cloud previews, recaps and print pushes can now go out for such a name, and the cloud digest's Today's reporters table shows `held` on it.
- Such a name now counts toward the after-close cluster of three that holds individual cloud recaps for the morning debrief, so a night that used to send two cloud recaps can send none. The Mac follows the same rule.
- The Mac's push gates already counted these names, so the cloud's push gate now does too; the gate itself (held / watchlist / read-through) is unchanged.
- The option expiry is decided on the snapshot's day: a name whose only option expires while the Mac sleeps for days stays covered until the next snapshot.
- The Mac's reader is blind to security type for a direct holding, so a held fund or ETF reads as held; the one visible effect is a read-through target.

**Decided by Claude after the review, for the owner to confirm.** If building the new list fails, the snapshot is still written with the field left out, and the cloud falls back to the old list. The alternative (abort the snapshot) would have stalled every cloud fallback on one helper bug.

**Deploy order.** Worker first, then the Mac. The 02:00 snapshot runs from the main checkout, so version 14 starts with the first snapshot after the merge, whatever the Mac app runs; an older Worker ignores the field, so no order breaks anything.

## 2026-10-12 — Nightly-QA landing (PRs #110 and #111, plus a stranded fixer commit) and four owner rulings

**What landed.** Eleven nightly fixes: PR #110 (one commit, merged), PR #111 (nine commits, cherry-picked) and the 2026-10-12 fixer commit that never got a PR. Three read-only reviews that ran the code, then six review-fix commits, a sandbox browser pass and the full suite.

**Why PR #111 was cherry-picked, not merged.** One commit's subject carried a live row count for a held security inside its finding tag. The code is unchanged; the tag is reworded. The PR is closed unmerged and its original commit is still reachable on GitHub under the PR ref (covered by the open `github-support-history-purge` decision).

**Owner rulings (2026-10-12).**
1. **Import: the per-file error guard is for previews only.** A file that throws during a preview is reported as that file's failure and the other files still preview. A throw at commit fails the whole request, as before the fix: a statement that fails at commit must not be dropped quietly from a monthly import. The import pipeline stays a protected area; the change there is one rethrow line.
2. **Levels: adding a level outside the scanner's range asks first.** This reverses the earlier note in the route ("marking structure to arm later is legitimate", saved with a warning). Add, Edit and Reactivate now behave the same way, and one click overrides. An already-crossed level asks first on all three create paths: the Add form, the chart-click popover and the suggested-level Accept button.
3. **Security page hero on a phone: narrow fix.** Ordinary tickers keep the price beside the symbol; only a long symbol wraps inside its column. The fixer's first version stacked the price under the symbol for every security.
4. **Day move: a missing session cost is never borrowed.** A name whose cost in the measured session's book is missing is left out of the day move and counted, never measured from a later row's restated cost. This confirms the fix as built and follows the "never default a cost" rule.

**What the reviews found that a green suite did not.** A third create path the fix missed (suggested-level Accept); the original transaction-count defect still present under an account filter, and new true totals that privacy mode did not mask; a real-looking option contract quoted in a test comment and a source comment; an out-of-scope behaviour change in commit-mode imports where the done screen would not have shown the failed file.

**The nightly fixer died three nights running (2026-10-10 to 10-12).** Each night it started the test suite in the background and ended its turn to wait for the result. In headless mode that ends the process, so its commits were made and nothing was delivered: no PR for the last night, no run report for any of the three. The fixer skill now says to run every suite as a foreground command and never end a turn to wait on one. The deep-sweep skill already had the twin rule for its zone agents.

**Lessons.**
- A fix at one entry point needs a search for every caller of the same route; the reviewer found the third by grepping for the route, not by reading the diff.
- A finding tag is part of the commit subject and can carry a live figure; scan tags as well as message bodies.
- When a fix touches a protected file, the review brief should ask for the whitespace-ignored diff, so re-indentation does not hide the real change.

## 2026-10-12 (afternoon) — Owner rulings on the pending QA decisions

The owner ruled on the 37 findings in `qa/findings/DECISIONS-PENDING.md` in one session. Ledger rows carry `decided_by: user 2026-10-12 session` and the ruling in `disposition_plan`. Direction only here; figures stay in the gitignored ledger.

**Ruled as recommended, code or wording only (20 findings now fixer material, 1 closed):**
- Chat history under privacy mode: title a conversation from the user's first message and mask only figures in it.
- Recap scoreboard: use the worksheet's adjusted actual and show the vendor figure as a footnote; a basis label when there is no worksheet actual. Mac and Worker together.
- Today's IBKR line: label it with the session's date unless the session is today's Eastern date.
- Macro cards: name the reference month from FRED's observation period.
- Sector donut: reword the caption (a slice is a sector's net value). The donut's basis is not ruled.
- A hand-entered earnings date in the same week as a confirmed vendor date asks first, with its own acknowledgement flag.
- Rate presets: an interest-rate hedge fund is listed as not modelled, named and counted, never given a figure.
- Digest Preview under privacy mode: a notice that the preview shows the email as sent. The composer is untouched.
- Unmapped Vanguard account in an import preview: the warning says the rows are excluded, counts show none for them, and only the last four digits print. Wording and counts only; parsing and commit do not change.
- Account footers: date the measurement; a carried day says where it was carried from; a price-date mismatch is named as one.
- Canonical CSV rejection: detection stays strict; the message names the reason and the expected header; the guide is corrected.
- Level suggestion prose: prefix it with its detection date and price.
- Macro theme evidence line: build it from the event row.
- Scenario "live now" badge: match on subject keywords; no badge without a match.
- Integrity section: a "Checks run" line with every check's state.
- Phone holdings table: sticky Symbol column.
- Cash-Deploy: stop at each sector's gap and show the remainder as unallocated.
- Source counts: label both counts.
- Archived alert card: "Held when fired (date)".
- Expected 409 answers that log a console line: accepted and closed; the status code is the contract.
- Archived recap viewer with blank actuals: no viewer change; it follows the open earnings-reconcile decision and stays pending behind it.

**Ruled in two halves (13 findings): the code half is fixer material; the repair half is run by the owner, one at a time, each rehearsed as a dry run on a database copy first.** Empty-enrichment articles; funds with no sector look-through; a macro actual on a different basis than its consensus; alert advice quoting a stale price; pre-split lots shown as a loss; a trade grade citing a wrong period high; a failed chat turn saved with no answer (the chat component and route are protected: smallest change, by PR); macro themes cached before the citation check; exclusion reasons cut mid-word; a crypto factor tag on banks; an 8-K viewer with run-together text; a put whose sale is booked twice. One more is a data step only: classify the underlying of an option that sits in the wrong sector.

**Bar volume (ruled: scale at write and repair stored bars, on one condition).** The condition was that IBKR's documentation states the unit. It does for streamed sizes and for five-second real-time bars ("Volume for US stocks has a multiplier of 100"), and it does NOT say so on the historical-bars page. So nothing is built yet. Next step is an evidence check that needs no write: compare stored daily bars for a liquid ETF with the exchange's published volume for the same days.

**Not ruled.** The two live-closed lot findings wait for the pending-lots design, which gets its own session. Also left open: where price and valuation rows dated on a non-trading day come from, the donut's basis, automating the sector-weights fetch, and the crypto preset's treatment of a "Moderate" tag.

## 2026-10-12 (late afternoon) — First repairs from the rulings; one unapproved live write and its guard

**Repairs run on the live database, each after a rehearsal on a copy, each behind its own backup in `data/backups/`.**
1. **Pre-split lots in the Roth (owner approved).** The statement's split had come in as a plain transaction row, and the lot engine only replays splits recorded as corporate actions. One import-mode corporate action was added, tied to the statement's import batch, and lots were recomputed. Checked before and after against per-lot and per-sale digests: a recompute with no change is identical to the live book; with the split row, every other lot and every realized sale is identical; the affected lots keep their cost basis to the cent and now equal the holdings row.
2. **A country fund typed as a stock, and its options in the wrong sector (owner approved the sector step).** The fund is now typed as an ETF with the sector the app already gives broad and single-country funds; the existing option-sector repair then moved its four option rows and stamped them as inherited. Five rows differ from the backup, no others.
3. **Stale moving-average advice (owner approved going past dry runs).** The existing repair cleared the stored advice on the two alerts it listed. It makes no AI call; the next suggest pass refills them.
4. **Fund sector look-through (owner approved going past dry runs).** The quarterly refresh ran once, against a copy; the result was checked there (every fund's weights total 100, every sector name is canonical) and then copied into the live table in one transaction. Funds with no equity sectors (money market, bond, rate hedge, gold) were skipped by the script's own check and kept what they had. The broad-market fund that scenarios used to skip now has its look-through. The weights are AI web-search data validated by their total only; treat them as approximate.

**The unapproved write.** Step 2's type change reached the live database during what was meant to be a rehearsal: `scripts/repair-etf-types.ts` hardcoded the live path and never read the override the operator had set. One row, one field, the correct value, behind the script's own backup. The owner was told at once and chose to keep it.

**The guard.** That script now reads `REPAIR_DB_PATH` and prints its database path first. `tests/repo/repair-scripts-rehearsable.test.ts` fails on any new `scripts/repair-*.ts` that takes neither `REPAIR_DB_PATH` nor `--db`; twenty older scripts are listed there as live-only and must be read before any rehearsal.

**Bar volume: the evidence does not support a fixed multiplier.** For one large stock over seven sessions, IBKR's own connector reports exactly 40 times the stored daily figure, and a public consolidated source reports 65 to 77 times, varying by day. Multiplying stored bars by 100 would overstate volume. Nothing was built. Open: find out from a live TWS request what the field holds.

**Lessons.**
- Before the first `--apply` of any script, even on a copy, read how it picks its database. This repo has three ways: `DATABASE_PATH` (the app's module), `REPAIR_DB_PATH` (newer repair scripts) and a hardcoded path (older ones).
- A dry run that does not print its database path cannot show that the override was ignored.
- A backup written by `sqlite3 .backup` is in WAL mode; open it without `-readonly` to compare.
- A recompute with no input change, run first on a copy, is the control that makes a later difference attributable to the repair.

## 2026-10-12 (evening) — Decision queue: owner rulings, one record at a time

**Authority.** The owner chose "clear the decision queue" at session start and answered each question below in the session. Nothing here was built in this entry; each ruling names what is owed.

1. **A multi-file import that fails part-way says what was already written (`rule-landing-followups-2026-10-12`, item b).** When a later file fails at commit, the error screen lists the files already imported and says they can be undone from the import history. Wording only: the commit keeps its present behaviour (a throw fails the request; earlier files stay written). An all-or-nothing commit was offered and not chosen. This is the owner's yes for a change inside the protected import flow, limited to that message.
2. **The "already crossed" level question opens with focus on Cancel (same record, item k).** Enter cancels; adding takes a deliberate click or Tab. Scope is the level-create question (all three create paths, which share `createRefusalPrompt`), not every app dialog: a dialog-wide change was offered and not chosen.
3. **Gift months: the convention is confirmed as built (`confirm-gift-month-convention`).** The snapshot's deposits-and-withdrawals field stays cash-only, the stored monthly return treats each gift as a dated outflow, and the stored investment gain leaves gifts out. Putting gifts into the flow field was offered and not chosen.
4. **June 2026 is restated the same way (same record).** Its three stock gifts become dated outflows. It changes a published return, so it is rehearsed on a copy first and the before-and-after goes to the owner before any live write. Restating every earlier gift month was offered and not chosen.
5. **GitHub cache purge: draft the request (`github-support-history-purge`).** The draft is in gitignored `docs/private/`. Checked the same evening: pre-rewrite commit ids still load by URL and through the API, the repository's 95 pull-request refs still exist, and it has no forks. The owner sends it; the record stays open until then.
6. **Bar volume: a live read-only TWS request was allowed, on a spare client id (`bar-volume-unit-open`).** Result below.

### What the stored bar volume holds (settled by the live request, 2026-10-12)

**Method.** A throwaway script connected to TWS on client id 77, asked for daily `TRADES` bars in the app's exact request shape (SMART, regular hours) for four US names, printed the raw fields and disconnected. It opened no database. The same sessions were then read from IBKR's own connector and from a public consolidated source.

**Findings.**
- **The app stores what TWS sends.** Raw volume and trade count equal the stored rows bar for bar (one share of difference on one bar).
- **The field is in round lots, and the lot size differs by security.** IBKR's connector reports shares. For two names priced above 250 dollars it is exactly 40 times the TWS figure on every session; for two names priced below 250 dollars it is exactly 100 times. That is why no single multiplier fitted on 2026-10-12: the earlier check used one high-priced name and saw only 40.
- **TWS applies today's lot size to the whole history.** A mid-2025 window for a name now in the 40 tier only makes sense at 40 (at 100 it would exceed the consolidated tape), although that name was priced under 250 dollars then.
- **Even in shares, IBKR's figure is a filtered count.** It runs at roughly half to nine tenths of the public consolidated volume, varying by name and day. It will not match a quote screen.
- **Inferred, not read from a document:** the 100 and 40 sizes match the price-tiered round-lot sizes US markets adopted in late 2025 (100, 40, 10 and 1 share by price band). Four names were tested, none in the 10 or 1 tiers, no option and no non-US contract. IBKR's documentation page refused the fetch.
- **Seen on the way, separate defect:** one stored daily bar holds about half of what TWS now reports for that session. It looks like a bar captured before the close and never refreshed.

**What this means for a build (not ruled, nothing built).** A fixed times-100 is wrong. A lot size guessed from the price is unsafe: the tier is assigned from an earlier average price and reviewed on a schedule. The build needs the lot size from the broker per security (not yet checked which contract field carries it), or a share-denominated source, or a TWS setting that sends shares; and a stored bar goes stale when a security changes tier, because TWS rescales the whole history. Until then the honest label is "round lots".

### Second batch (same evening)

7. **The 2026-10-07 builder judgment calls are all confirmed (`confirm-builder-rulings-2026-10-07`).** That covers the "controller rulings" and "controller choices" lists in the four 2026-10-07 entries (both build waves, the September import, the basis-verified marker), including the one live-data change that reached past the ruling it served: two earlier gifts of one stock had each other's lots and were corrected to the broker's gifted summary. One item was already overturned and stays overturned: the later of two hand-entered earnings rows is refused on the manual buttons too (2026-10-08).
8. **The phone chat layout is kept (`confirm-phone-chat-layout`).** The owner looked at it on the iPhone.
9. **The two flagged donated lots are marked "basis verified" by Claude through the app's own route (`giving-mark-lots-verified`),** with the fund's final partnership tax form as the source, behind a backup, with the rows shown before and after.
10. **Still waiting on the outside world:** the brokers' realized-gain reports and the tax preparer's answer on the short-term gift lot. Both records stay open.

**Item 9, done the same evening.** The Giving reader listed exactly two lots in the `implausible` state, matching the record. After a backup (`data/backups/`, gitignored), both were marked through `POST /api/donations/lots/:id/basis-verified` on the installed app with a session minted for the purpose and revoked straight after. Read back: the marker table went from no rows to two, each with its snapshot of basis and quantity, and the reader now returns `verified` for both (one lot feeds six gifts, the other one). No tax input changed and nothing was recomputed.

### June 2026 restated on live (same evening, owner approved after the rehearsal)

- **Rehearsal on a copy.** The three June gifts (the donor-advised fund's own values, already on the linked share-transfer rows) were treated as dated outflows in a Modified Dietz over the 30-day month. The ledger-based cross-check, which is computed from transactions and not from the stored figure, was about a hundred basis points from the stored June return before and about five after. Of 144 account-months audited, exactly one changed.
- **Live write.** After a backup, the return and the investment gain on that one monthly snapshot were updated in a single guarded statement (it matches only if the old values are still there). Deposits and withdrawals stay at zero. Compared with the backup, one row of that table differs and no other. Figures are in gitignored `docs/private/june-2026-restate/`.
- **Found on the way, answered by the owner.** One option contract left the account late in June with no destination on the statement and no donation record. The owner: it was offered to the donor-advised fund, which does not accept long-dated options, and was sent back. The ledger agrees: the same contract returns in early August. So it is not a gift and Giving is not missing a record. June carries the leg out and August the leg in, each inside that month's gain; across the year they offset except for the contract's own price change while away, which is a real result. Not restated; not ruled.

### Four QA questions left unruled in the afternoon (same evening)

11. **Sector donut: a slice is the sector's gross long value.** The caption states the whole short book as excluded, and says the Breakdown table nets where the donut does not. This replaces the afternoon's caption-only wording (a slice is a net value) for the donut; the table keeps netting.
12. **Fund sector weights stay a manual refresh.** No paid call runs unattended. The already-ruled flag for a held fund with no weights is the guard. Fetching for a newly held fund, and a quarterly job, were offered and not chosen.
13. **Crypto preset: a "Moderate" name keeps half the shock.** The bank rows were a wrong tag, whose repair and prompt change are already ruled. No scenario figure changes.
14. **Rows dated on a non-trading day: investigate, read-only.** Findings follow in this entry when the trace is done; no change without a further ruling.

### Item 14: where rows dated on a non-trading day come from (read-only trace, same evening)

- **The TWS sync is the main writer.** `lib/tws/positions.ts` and `lib/tws/streaming.ts` stamp holdings, prices and the live account snapshot with today's Eastern date and never ask the market calendar. Opening TWS on a Sunday or a market holiday therefore writes the last session's closes under that day's date. In the live data since July: price rows on eight Sundays and on one full-closure holiday, each with a live snapshot for the IBKR account.
- **The other two live writers already check.** The Plaid sync returns `market_closed` on a closed day unless forced (`lib/plaid/refresh.ts`), and the IBKR Web API fallback writes prices only on a trading day (`lib/ibkr/refresh.ts`). Both use `isMarketClosed` (`lib/calendar/market-holidays.ts`), so the helper the TWS sync lacks already exists.
- **Daily valuations exist for every calendar day by design.** A day with no fresh data is carried and labelled `estimated`.
- **The footer finding had a second cause that is not a closed day.** On the Friday in question the IBKR account had no rows of its own at all (no TWS sync and no Web API fallback row), so its valuation was a carried estimate from Thursday under Friday's date. And the Plaid sync, which runs before the open, stamps the run date on prices that are the prior session's close.
- **Not traced:** one Plaid-sourced price row per Saturday for a single security, with no holdings row beside it, although the scheduled Plaid sync skips closed days. A forced sync is the only path found that would write it; what triggers it on Saturdays is unknown. Also not traced: why the Web API fallback wrote nothing for IBKR on that Friday.
- **Not ruled.** Choices for a later ruling: the TWS sync stamps the last trading day when the market is closed; or it keeps the run date and the readers date the measurement; and whether the existing closed-day rows are re-dated by a rehearsed repair.

## 2026-10-20 — Earnings week hardening: watch metrics from previews, three Hub fixes

Owner asked for the Earnings Hub to be bug-free for the week, for the earnings items on the to-do list, and for the company-specific figures previews talk about (Micron's margins, Nike's China) to be tracked on the live sheet as the numbers come in.

- **Watch metrics ride the existing extra-metric line, not a new table.** `extra_metrics_json` already compiles into sheet lines the release extractor fills, with conflict detection, recompile and the modal. The extractors now fill it (`lib/earnings/watch-metrics.ts`). A new table would have needed its own compile path, merge handler and Worker story for no gain. Detail: `docs/reference/earnings-pipeline.md` §Watch metrics from previews.
- **Derived ids.** Random ids would give every newsletter issue its own copy of "Gross margin". The id hashes the figure's identity (name tokens, period, unit, basis), so sources converge on one line. Kind is derived from the period because it is a conflict field outside the id.
- **Topics without numbers are lines without bogeys.** The owner's Nike example is a topic, not a number. Mapping it to the printed figure that measures it is what lets the sheet show the answer at 16:05; the extractor's no-compute rule still applies, so a growth rate the release does not print stays not disclosed.
- **Extractor version 2, and R20 reads the ledger.** Without the R20 change the version bump re-read nothing that mattered: every article version 1 had extracted was banked as read off its bogey row. Cost: one re-read per (armed event, mentioning article) in the 14-day window, capped at 8 model calls a pass.
- **Bug: an unlabelled hand-entered bogey duplicated on every save.** SQLite's UNIQUE never matches NULLs, so the ON CONFLICT clause never fired for `source_label IS NULL`; the sheet read the oldest row. `upsertBogey` now updates the row it looked up, by id, oldest first, which also makes the sheet read the new figure where duplicates are already stored. The stored duplicate rows are not removed (no repair run); they show as extra cards in the modal until deleted there.
- **Bug: the slot-default release stamps opened the window after typical releases.** 08:00 / 16:15 opened at 07:50 / 16:05; a 07:00 before-open or 16:01 after-close release fell before the window, the wire road dropped it and EDGAR's lookback did not reach it. For exactly those two stamps the window now opens at 06:00 / 15:55 (`SLOT_DEFAULT_PRE_MS`, `lib/print-watch/window.ts`); the end is unchanged. A real resolved time equal to a stamp costs only earlier polling.
- **Bug: a parse nobody accepted polled every two seconds into the next day.** The hot rule predates R-D21 (the read follows the first accept); it now needs an accepted line.
- **Round, then sign (to-do 2026-10-12 (a)).** One import-free helper per side (`lib/format/signed-fixed.ts`, `workers/cron/src/signed-fixed.ts`, byte-identical below the header and parity-pinned) now formats the earnings email, briefing, post-print sheet and Worker figures that used `x >= 0 ? "+" : ""` before `toFixed`. Visible changes: a figure that rounds to zero prints unsigned ("0.00%", "$0.00"), and a negative dollar delta reads "-$0.05". The Mac's `formatFinnhubFigure` EPS took the same helper so it matches the Worker's today's-reporters figure. The Worker must be deployed with this.
- **Armed-event deep read, and the sheet's source ranking (owner request, same day).** Arming a name now enqueues a prepare step that reads every preview from the 10 days before the print together on the frontier tier, matching the company by ticker or by name, and stores one reconciled `Deep read` row. One call per new pre-print article, so a handful per armed name. To make that reading count, `compileContracts` ranks rows by source (manual, upload, deep read, single-article newsletter, vendor) before rowid. This also settles the bug audit's open point that the vendor row, minted at arm time, outranked the desk's own sheet; reverse it by editing `BOGEY_SOURCE_RANK_SQL` if the owner rules otherwise. The model is not shown the stored numbers, so it cannot pass a vendor figure off as the newsletters'.

## 2026-10-20 (later) — The preview email lists watch lines with no number (owner ruling, TODO w5)

The cloud session left one owner question: should the preview email list the topic-only watch lines ("what the print is judged on") as well as the numbered ones? Owner: yes. Built the same day on the Mac.

- **A separate prompt block, not a bogey entry.** `topicWatchLines` (`lib/earnings/bogey-prompt-entries.ts`) lists each watch line no source gives a figure for, once (the derived id is the key; a line any row gives a figure for is left out because it already prints as a numbered line). The preview prompt prints them under "Watch lines with no bogey yet" and asks the model for one row each in its line-by-line table, `—` unless a web search finds a cited figure. The block is kept out of `bogeysPrintedInPrompt`, so a row holding only such lines still makes no bogey claim and can never be "the primary consensus reference".
- **Read from every row with content.** The context builder reads them from `getBogeysWithContentForEvent`, not the printed rows, because a topic-only row is not a printed entry.
- **Preview only.** The recap prompt shares the bogey block but lists none of these (the ruling was about the preview); `tests/digest/earnings-prompt-empty-bogeys.test.ts` pins both phases.
- **Worker unchanged.** The nightly snapshot carries no `extra_metrics_json`, so the cloud's fallback preview lists no watch lines, numbered or not; the documented difference stands.
- **Rehearsal.** No live row carries watch lines yet (the extractor went live the same day), so the first real check is TODO w1.

## 2026-10-20 (QA landing) — PRs #112 to #118, review fixes and judgement calls

The owner left the session free for work that needs no ruling. Six nightly-QA PRs (22 fixes) were merged into `claude/qa-landing-2026-10-20`, reviewed by three read-only agents that ran the code, fixed in one wave with one owner per file, re-reviewed, built, smoke-tested and checked in a sandbox browser. Merging to `main` and deploying wait for the owner.

- **Merge conflict.** #112 changed `positionFields` in `lib/queries/market-snapshot.ts` to take an unmeasured reason (null = measured); #114 still passed the old `sessionKnown = true`. Resolved as null; both reviews confirmed it.
- **Account footer measured day (critical, #118).** The fix took the newest valuation row not marked estimated. Accounts whose valuation rows are estimated every day would have read "carried from" a date weeks old on every weekend. The measured day is now the account's newest holdings date on or before the valuation date, read as one date with `ORDER BY … LIMIT 1`. It does not choose current holdings, so it does not go through `latestHoldingsPredicate`, and the latest-holdings guard is not involved. A cash-only account keeps the old rule.
- **Regression split date (critical, #116).** A split is applied at the end of its effective date (as the lot engine does), so the close on that date is adjusted too. A series that shows no step at the split is treated as already adjusted. A pair more than seven calendar days apart is dropped, mirroring `MAX_RETURN_GAP_DAYS` in `lib/compute/risk.ts` (not exported; a pointer comment keeps the two together).
- **Chat pre-release state.** The calendar tool uses `isPreReleaseActual`, so a figure saved before the release is not "reported". `tests/repo/pre-release-actual-consumers.test.ts` now names `lib/chat/tools.ts` as a display exception: it words an answer and gates nothing. A VENDOR figure on a row with no real slot reads as reported (the stored 16:15 default does not hold it back, because Today clears its chip by the usual side the chat cannot see); a hand-entered figure keeps the stored time as its floor.
- **Chat ledger end.** The transactions tool reports each account's newest trade as the ledger end (`ledger_end_by_account`), plus the symbol's last trade under its own name.
- **Sibling fixes in the same wave:** expired options leave the chat portfolio context (both lists and the total, through `liveOptionExpirationSql`); the weekly briefing's released-last-week list leaves out a superseded twin; turning Hide amounts on re-hides a revealed digest Preview; the level span check reads a spelled number after an article; the market snapshot's missing-prior wording needs the book's latest session to be the quotes' own.
- **Not decided here:** whether the Fix-date route runs #113's confirmed-vendor-date check (decision record `correct-date-contradict-confirmed-guard`), and the closed-day stamp question, which limits two of these fixes (TODO entry "QA landing 2026-10-20" (b)).

**Landed and ruled the same day.** The owner approved the merge: PR #120 fast-forwarded `main` to `56f4389b` under the integration lock; the Worker was deployed first (version 2c34e2d7, Worker suite 1,025 passed), then the Mac through `npm run deploy`. The 28 QA ledger rows tied to these fixes (20 pending a PR, 8 merged and waiting for a deploy, each fix commit checked to be in `main`) are marked merged; the PR branches are deleted.

- **Ruling, `correct-date-contradict-confirmed-guard`: yes.** The Fix-date action on a hand-entered earnings chip (`POST /api/earnings/correct-date`) will also ask before it leaves a hand-entered date in the same week as a two-source-confirmed vendor date, with its own acknowledgement flag. The harm is the same as on the add path (two showing prints for one quarter); the question is separate, so it gets its own flag and never reuses `force` or `forceSlot`. The supersede guard stays off this route, as before. Build owed (TODO, QA landing 2026-10-20 item a).
- **Noted by the owner:** the closed-day stamp question (2026-10-12 evening, item 14) now also blocks CRWD's beta and the account footer's price-date warning.
- **Built the same day:** `POST /api/earnings/correct-date` answers 409 `would_contradict_confirmed_date` when a date move would leave a second print beside a confirmed vendor date, through the same check as the add path (`checkManualAddContradictsConfirmedDate`, which now also takes `excludeEventIds`: the rows on the date named as wrong are deleted by the correction, so a confirmed vendor date the user names as wrong never asks). The check applies to every Fix date that moves a date, not only on a hand-entered chip: the harm is the outcome, two showing prints, whatever chip started it. A same-date slot fix is never checked. The chip asks through the app dialog ("Fix anyway (two prints this week)") and resends the asked date and slot with `forceContradictConfirmed` only. Guards: `tests/api/earnings-correct-date-contradict-confirmed.test.ts`, `tests/dashboard/earnings-date-chip-fix-date-ask.test.ts`.

## 2026-10-22 — Armed-print filing summary: owner rulings and the calls made for the owner

Built on branch `filing-summary` (spec `docs/superpowers/specs/2026-10-21-armed-print-filing-summary-design.md`, reference `docs/reference/earnings-pipeline.md` §Filing summary). Codex reviewed the design twice (18 findings each, all adopted); the owner approved going straight to build. Every call below was made without the owner and is listed with what it costs if wrong.

**Owner rulings (2026-10-21 and 22).**

- Runs on every armed print, earnings 8-K only, plus its same-evening companion filings read through 20:00 Eastern.
- Default model Opus, high effort. Picker: Sonnet medium, Opus medium, Opus high, Fable medium, Fable high, framed as families that follow new releases.
- The choice is made per print from the Earnings Hub when arming, and can change until the print goes live.
- Every statement is footnoted to document, page and paragraph. Display stays in the app; a button makes the shareable HTML page, never by default.
- Playback agreed: armed row shows the choice; a push when the summary is ready and when a companion adds a section; re-run keeps earlier versions; failures say so in plain words with a retry; a half summary is never shown as complete.
- Figures are checked by the app (Codex finding 1, in full). A contradiction is shown, never hidden.
- Late arms: armed on the print day after the 8-K landed and before 20:00, the job goes back and runs at once; armed after 20:00 or for a past print, nothing runs until the owner clicks Run summary; disarm and re-arm the same day keeps the summary and re-runs nothing.

**Spec calls (mine, in the approved spec).**

- The choice locks when the first run is created. Cost if wrong: a change needs a paid re-run.
- Choice is a side table keyed by event, not a flag column; summary state follows the event through a date correction or merge. Cost: none visible.
- Fallback walks down the ladder (fable, opus, sonnet), never up. Cost: a cheaper model than the owner picked ran, and the panel says so.
- Foreign filers: first 6-K with an EX-99 is the earnings filing. Cost: a rare wrong pick shown as ambiguous.
- Companion allow list as in the reference. Cost: a form not on it is not read.
- A re-run redoes the whole chain; a later companion appends to the newest run only. Cost: older versions say they do not include it.
- Two attempts per section; a refusal or truncation is not retried. Cost: a one-off failure needs the Retry click.
- "In line" means within 0.5% of the comparator, inclusive. Cost: a narrow miss reads in line (the exact difference is shown beside it).
- A lost push beats a double one. Cost: a missed phone alert after a crash.
- The per-print choice wins over the Settings AI-models override. Cost: the Settings row for this feature does nothing (labelled "set per print").

**Build-time rulings (the SDD ledger, `.superpowers/sdd/2026-10-22-armed-print-filing-summary/progress.md`).**

- Task order: `choice.ts` first and alone, then the independent tasks in parallel. Cost: none.
- `REASON_CODES` exported from the checker; labels coverage tests pin it. Cost: a new code with no sentence fails two tests.
- The tick reaches the runner only through seams with a lazy import. Cost: a broken import skips the tick, loudly.
- A filing accepted after 20:00 on the event day is listed as rejected ("accepted after 8 pm") and not read. The owner's cutoff is kept exactly. Cost: Meta's 10-Q (accepted 8 seconds late) goes unread; see TODO.
- The tick starts from the print-watch `ensure` route (the Today hub), not at process boot. Cost: with no Today window open, the evening poll does not start until the hub is opened.
- Every stored filing is re-checked each tick against the event's current date and issuer. Cost: one extra pass over a handful of rows per tick.
- Disarm cancellation applies only to events dated today or later. Cost: a weeks-old pending Retry stays retryable after disarm.
- For a foreign filer a 6-K/A is a companion. Cost: one extra read on a rare evening.
- Growth is a percent (28.81), like ratio and percent operands. Cost: none; one convention.
- "Narrowed" and "unchanged" need two ranges; "raised" and "lowered" accept point figures. Cost: a point-vs-range raise compares midpoints.
- A bare date header reads as an instant only when no table column carries a duration word. Cost: a lost duration gives "periods differ", a warning, never a silent pass.
- "Periods differ" is a warning, never Contradicted. Cost: none.
- A bogey's period, unit and basis come from the frozen snapshot; the model's copy is ignored. Cost: none.
- A section headline containing a disallowed digit is blanked; the page heads it with form and time. Cost: an occasional blank headline.
- A dangling reference (placeholder with no figure, unknown citation, operand not in the claim) makes the claim "figure not bound". Cost: none.
- A bare four-digit year in claim text stays allowed. Cost: "opened 2000 new stores" is not flagged; deferred.
- Metric identity ignores qualifiers (net, total, gaap, adjusted, consolidated) and requires the measure nouns to agree. Cost: more "metric unconfirmed" on oddly worded labels (visible, honest).
- Basis needs source evidence. Confirming a non-reported basis needs the word in the figure's own clause or one unambiguously attached numberless clause; confirming "reported" needs no basis word in its clause or any numberless clause of the sentence, and text after the last quantity denies it. Cost: some correct reported figures in mixed sentences read "basis unconfirmed" (the safe side). Reached after five review rounds and a breaker trip on the checker.
- Source rounding is carried as intervals; Contradicted only when the stated value fails over the whole interval. Cost: none (fewer false Contradicted).
- For comparisons only, an actual and an outlook figure of the same kind and end date count as one period (actual against its own guidance). Cost: none.
- Quarter anchors (reported quarter, next quarter, fiscal year) resolve from the latest quarter column ending on or before the event date. Cost: a mis-dated column would mislead the anchor.
- Range bounds bind only to guidance low and high; repeated labels pair forward only. Cost: some range claims unconfirmed.
- A table-row quote must equal whole cells in order. Cost: a quote with a truncated label becomes "not found", visible.
- Task 8b (separate fresh agent) takes the open checker findings and the gaps the real Meta replay showed, because "0 checked" on a real 8-K would defeat the feature: hyphenated ranges, periods from section headings, "negative X", split parenthesised negatives, "eight (8) years". Cost: one more agent cycle and a couple of replays.
- Migration 099 grew before the owner saw it: `awaiting_retry` error class and `last_retry_key` (waiting companion, retry idempotency), then `filings.gate_passed`. Cost: the migration text the owner reads is the final one; rehearsal re-run on a VACUUM copy, foreign-key and integrity checks clean.
- On `model_unavailable` the run's other pending sections fail in the same transaction; Retry skips them and Re-run is the remedy; a cancelled event is not retried. A failed heartbeat aborts the in-flight call. Cost: none.
- Auto start uses the key `auto:<eventId>:<filingId>`; a new accepted earnings filing after a rejected one auto-runs. Cost: one extra paid run after a date correction.
- `actions.ts` sits beside the route so the route stays thin. Run summary is offered when an accepted filing exists and no run does. Cost: none.
- The panel shows the newest run whose earnings section is done, even while a companion reads; "in progress" means a newer re-run without a done earnings section. Cost: a re-run's companion is not shown until its earnings section finishes.
- The push key is `fs:<cik>:<accession>`, so a merge cannot double-push; network-failure reasons read `delivery_unknown`. Cost: a lost push after a failure.
- The company name may appear on the share page; raw error text never does. Cost: none.
- Retry also asks first (it spends money). Re-run is allowed while a companion of the shown run reads. Cost: none.
- The panel shows a contradicted claim's app arithmetic including the bogey value and its provenance. Bogeys are the owner's expectations, not portfolio data. Cost: none.
- One plain module `labels.ts` holds every owner-facing word; chip words are its set ("Not in the filing", "Quote matches more than once", "Figure not tied to the filing"). Cost: wording changes in one file.
- A print past 20:00 whose earnings filing is `time_unconfirmed` reads "found, but its filing time could not be confirmed — not run automatically", with Run summary offered. A manual Run summary or Re-run may use such a filing; automatic runs never do. Cost: an owner click is taken as the owner's judgement.
- Only gate-passed untimed earnings filings are runnable by click; revalidation covers them. Cost: an untimed filing that fails the gate shows "ambiguous".
- Output budget after the first live replay truncated at 32k tokens: 64k output cap, 10-minute call timeout, prompt bounds (12 bullets, 2 claims per bullet, 4 figures per claim, quotes of 30 words), schema version 2, usage kept on truncated and refused calls. Cost: worst case about $1.30 of output for one Opus high section.
- Real cost is about $0.77 for an Opus high 8-K section and $1.10 for a long PRE 14C, not the spec's $0.32. The owner is told $1 to $2 per print. Cost: the original budget estimate was low by two to three times.

**Build-time rulings after the docs commit (browser pass, UI fix wave, Task 8b).**

- Routine skips (graphics, XBRL parts, XML, JSON, ZIP, images) are listed in the coverage but do not mark a section incomplete; only a failed fetch, an oversized document, a missing stored copy or the input cap do. Deviates from Hardening 6's letter, because every 8-K would read incomplete. Cost: the owner is not alerted that an image exhibit went unread.
- Cost copy states the measured Opus high figure (about $0.80 per 8-K section, more for long filings) and price ratios (Sonnet half of Opus, Fable 2.5 times). Cost: none.
- Paid confirmations (Run summary, Retry, Re-run) focus Cancel, so Enter never spends. Cost: one extra click.
- A past armed print with no filing-summary state reads "No filing summary for this print" and its select is disabled (narrowed in the final review to prints dated before yesterday). Cost: none.
- Period labels (Q3, Q4 2026, 3Q26, FY26, H1) are allowed in claim text like a year. Cost: none; a label carries no magnitude.
- Basis is checked on every quote figure: a non-reported basis needs evidence, a reported figure fails on contrary evidence; a computed figure's basis is confirmed only when every input's is and they are equal. Cost: some lone figures read "basis unconfirmed".
- The prompt asks for the noun phrase naming the figure in the filing as its label (prompt version 4). Cost: none.
- A negative value for a metric named as a loss is refused (`loss_sign_double`); "income (loss)" lines are not loss metrics and keep the minus sign (one loss predicate). Cost: none.
- Definitional non-GAAP measures (free cash flow, "adjusted …", "non-GAAP …") are their own basis evidence. Cost: none.
- A colon-ended lead-in with basis words denies "reported" to the following blocks until a heading or a second plain paragraph, and confirms a non-reported basis only for the contiguous run of genuine list items right after it (bullet glyphs with or without a space, "- ", letter, roman or number markers, HTML list items tracked with a stack); a mixed GAAP/non-GAAP lead-in decides nothing. Cost: a list laid out as table cells gets no confirmation (a safe miss); Meta's reported $3.83 in a governed bullet reads "basis unconfirmed".
- Deferred, safe misses: a lead-in supplying the period as well as the basis; exempting the figure before "would have" from the lead-in's denial. Cost: those figures stay unconfirmed.
- `lib/ai/model-tiers.ts` keeps its comparator private (it must stay byte-identical to the Worker copy); `lib/ai/model-families.ts` has its own `compareFamilyVersions`. Cost: two copies of six lines.

**Final whole-branch review rulings (2026-10-22, all reviewer findings accepted).**

- C1: a late arm (`manual_only`, armed at or after 20:00 or for a past print) gets ONE discovery pass that stores the event date's filings like a catch-up and creates no run; completion is recorded in `catchup_done` so it never repeats; the tick visits such events whatever their date (at most five a tick); a print armed before its date and never polled is not backfilled. Cost if wrong: one extra SEC look per late arm.
- C1: the panel copy stays "Armed after 8 pm — nothing runs on its own", with Run summary once an accepted earnings filing is stored. Cost: none.
- `pastWithoutSummary` is "dated before yesterday (Eastern)", because the tick still polls yesterday's print. Cost: none.
- I1: a heartbeat that throws inside its timer is ignored (the claim goes stale; the compare-and-set finalize refuses safely). Cost: a takeover after five silent minutes.
- I2: polling and section running have separate latches (a poll latch and a per-event in-flight set); DB claims remain the only money guard. Cost: two model calls for two different events may run at once.
- I3: a missing stored copy never rejects or resets; the event's detail says "stored copy … missing — not re-checked". Revalidation covers events dated within the last 14 days (the simpler option: a correction moves filings onto the event's current, recent date). Cost if wrong: a correction that moves filings onto a date more than 14 days old is not re-checked.
- I4: a manual Run summary pushes like an automatic run; a re-run never does; the key stays per SEC filing. Cost: none.
- I5: a runner that fails to load is logged with `console.error` and every armed event of today and yesterday shows "summary runner failed to load — report this" until a tick loads it. Cost: the stored detail is overwritten while the fault lasts.
- Any armed event left `cancelled` is re-armed whatever its date (a later re-arm is a late arm; the discovery pass is owed only when nothing is stored). Cost: none.
- `sec_unreachable` on a print outside the tick's window reads "SEC was not reachable; nothing more will run on its own" and the panel stops polling. Cost: none.
- An accepted earnings filing whose automatic start found no model is started on a later tick under the same key (`ensureAutoRun`: `found`, or `past_cutoff` on its own day, and no run). Cost: none; the key makes a repeat a no-op.
- A `request_key` UNIQUE race at insert answers with the existing run. Cost: none.
- A bogey row from an unknown source is labelled "other source", never "Finnhub consensus"; a parity test pins the TypeScript kinds to `BOGEY_SOURCE_RANK_SQL`. Cost: none.

**Final review follow-ups (2026-10-22).**

- A print armed BEFORE its date that the app never polled is handled like a late arm once its date is before yesterday: made `manual_only` first, then one discovery pass; also prints armed before the feature existed, at most 5 per tick. Cost if wrong: one SEC look per old armed print, spread over ticks.
- The runner-load fault is a settings record (`filing_summary_runner_fault`) read by the view, never written over a stored poll detail. Cost: none.
- Late-arm candidates rotate by last look (never-looked first); after 10 failed discovery passes an event stops with "SEC discovery kept failing — Run summary unavailable" (failure counts in `settings`, no migration change). Cost: an event whose SEC data came back after ten failures needs a re-arm.
- An armed print left `waiting` or `found` after its date leaves the window resolves to `past_cutoff` with no fetch and no run; a `waiting` one reads "Polling stopped before 8 pm (the app was not running)" instead of "No earnings 8-K filed by 8 pm", which would be untrue. Cost: such a print offers no Run summary unless a filing was already stored.

**Not built or deferred.** See the TODO entry "Filing summary follow-ups (2026-10-22)": the 20:00 cutoff question, the Settings redesign, the tick starting with the Today hub, and the deferred minors.

## 2026-10-23 (QA landing) — PRs #121 to #123, review fixes and judgement calls

Three nightly-fixer PRs (11 fixes) were merged on an integration branch, reviewed by three read-only reviewers that ran the code, corrected in five review-fix commits, and re-reviewed. The owner approved the fix wave, including two older defects in the same files.

- **Defense, ETF protection is judged in a crash.** PR #122 stopped netting positive-delta options against a short ETF stack. That credited a written put as full protection, even on a net-long position. Rule now: short ETF shares plus long puts, minus written puts, floored at zero. A long call is neither credited nor subtracted (it expires worthless in a crash). A written call is never protection and earns no hedge-book row; this also covers ETF options held with no shares. Every option lands in exactly one row and the rows sum to the group's net exposure (pinned by a generated-book invariant test): leftover ETF legs that net negative are a new bet kind, `etf_bearish_options` ("bearish ETF options"), a net-long remainder is a speculative row, and `naked_short` is kept for net-negative groups only. The single-name branch (a written put against a short stock is not a hedge) and the long-core branch are unchanged. A covered call is still scored as a partial long hedge, at its delta. **Owner ruling, 2026-10-23: that stays.** A covered call counts as a partial hedge, not as income with no crash protection (decision record `defense-covered-call-scoring` closed; no code change).
- **Filing summary: the companion cutoff moves from 20:00 to 21:00 Eastern (owner ruling, 2026-10-23).** Trigger: Meta's 10-Q on 2026-10-21 was accepted at 20:00:08 and listed as "accepted after 8 pm", unread. The grace-window and "Read it" button options were not chosen; the owner moved the line an hour instead. One constant (`CUTOFF_ET`, `lib/filing-summary/poller.ts`) sets both the poll window's end and the acceptance cutoff (inclusive at 21:00:00); every owner-facing "8 pm" now reads "9 pm". A filing accepted after 21:00 is still listed and not read.
- **Reaction capture fills, never replaces.** PR #122's "never replace a measured snapshot" froze snapshots whose benchmark legs were measured but whose own-stock leg was not. A capture now merges: measured stored legs stay as stored, missing or pending legs take the new capture, and it is skipped only when every expected leg is measured. The snapshot-level capture stamp is kept (it already postdates the window); a pending leg the capture cannot fill is dropped, so no stamp makes it read as measured.
- **Cost-basis reconciliation.** A pair with open lots on both sides is a quantity mismatch even when the signed net matches. A short holding's broker basis is compared as minus its magnitude (the TWS sync and the Web API store it negative), so shorts no longer show a false basis variance.
- **Judgement call for the pending-lots design session (owner approved landing it):** PR #123 treats a long lot under a LIVE-origin short holdings row as pending statement, not an open lot. A statement-grade short with a long lot stays real drift. This widens the 2026-10-02 pending read model (a live zero row); the pending-lots design session should confirm or replace it.
- **Chat ledger-gap note** names the statement date that shows the position flat (the missing sale falls on or before it), capped at 50 notes, newest first.
- **Sector donut** ranks long slices by long value before the roll-up into Other.

## 2026-10-26 — Open owner questions ruled by Claude, on the owner's delegation

The owner asked Claude to make the open calls ("You make the decisions. I don't have the bandwidth to."). Each ruling below is Claude's, made for the owner, and the owner can reverse any of them. Two items stay with the owner because no one else can do them: the broker realized-gain reports (`broker-realized-gain-reports`) and the tax preparer's answer on the short-term gift (`tax-preparer-short-term-gift`). A live-data repair still needs the owner's one-word go before it writes (global rule); everything else is code.

1. **Closed market day (DECISIONS 2026-10-12 evening, item 14): the TWS sync writes no price, holdings or live-snapshot row dated on a day the market is closed,** exactly as the IBKR Web API fallback already does (`isMarketClosed`, `lib/calendar/market-holidays.ts`). Rejected: stamping the last trading day (it would write a second copy of a close the session already stored and could shadow that day's real row) and dating the measurement in every reader (many readers, one writer). Metadata that is not a close (quote cache, contract details) still updates. The existing closed-day rows (the rehearsal found 20 dates since January: 17 Sundays and 3 holidays; 2025 holidays are not in the holiday list and stay) are removed by a rehearsed repair script that takes `REPAIR_DB_PATH`, after the owner's go, followed by a rehearsed Recompute (the repair bumps the tax input generation, so the lot-drift check reads Unchecked until then). Correction to the line above: a closed day has NO daily valuation row (`computeDailyValuations` writes only dates with a price), like every other weekend; nothing is carried. The repair must also clear recon tombstones left alone on a closed date, or the next day values the account at zero holdings (found in review). Holdings age in Data Confidence is measured in trading days, so a weekend no longer shows an unfixable stale warning. The IBKR Web API writer follows the same rule and also skips its dated ledger FX row on a closed day. The Saturday Plaid row and the empty IBKR Friday stay untraced, read-only, until they recur.
2. **Pending lots, shorts and options: the twelve recommendations in `docs/superpowers/specs/2026-10-08-live-closed-options-shorts-pending-design.md` §11 are accepted as written,** including the two follow-ons that needed a yes: the long-stock skipped-guard slice (question 6) is queued directly behind this build, and the re-symbol mapping moves, values unchanged, into one small module under `lib/` that the repair script imports (question 10). Reason: the design's rule (a statement zero alone never returns a lot to "open and valued") is the conservative one; a lot two sources call flat must never show a paper gain again. PR #123's treatment of a long lot under a live-origin short row as pending (2026-10-23) is confirmed as an instance of question 1.
3. **Significant Moves evaluates shorts, in every scope.** A short's move is shown as its effect on the position: a rise is adverse. As built, the Worker stays long-only: its snapshot carries only Vanguard non-Roth holdings with quantity above zero and no side, so it cannot see a short without a snapshot version bump. The Mac's email universe is the same Vanguard set, so an IBKR short never reaches either email; a parity test pins the gap and fails if the snapshot starts shipping shorts. Reason: a short-heavy IBKR scope otherwise hides its largest exposures, and the 2026-10-08 builder choice was never put to the owner.
4. **Chat titles in privacy mode mask their figures** with the existing `maskTitleFigures` (`lib/chat/conversation-title.ts`). The edit inside the protected chat component is allowed for the title rendering only; nothing in the `useChat` transport or the `streamText` route changes.
5. **Greeks priced at the assumed default volatility stay in the tile totals, labelled** (q4; Codex agreed 2026-10-07). Leaving them out would understate exposure; a guessed volatility moves delta far less than dropping the row does.
6. **Giving:** (d) is closed as already handled (a flagged lot ranks last within its holding period since 2026-10-08). (e) **A flagged row keeps showing its own basis and gain** beside the flag; the year total still drops it. The figures are what the owner needs to investigate the flag.
7. **A sent earnings preview attached to a hand-entered row that moves to a later date is released when the sent preview could not cover the new date** (the same test as the repoint rule: sent before the day before the new date), so the new date gets its preview. A move of a day or less keeps it, so no duplicate goes out for what is the same print. As built: release deletes the row (no history kept, the precedent `correct-date` already set), no migration. Known cost, accepted: moving a row later and then back can send a second preview, but only while the cloud Worker is unreachable (the 30-hour sent marker otherwise blocks it). A preview sent after 20:00 Eastern is judged on its UTC day, which errs toward keeping it. Reason: a preview is a promise about a specific print date (CLAUDE.md, the repoint invariant); one sent for a wrong date is not a preview of the new one.

## 2026-10-26 (pending lots) — Options and shorts read as pending, built from the 2026-10-08 design

Built on the owner's delegation (2026-10-26 item 2) from `docs/superpowers/plans/2026-10-26-pending-lots-options-shorts-plan.md` (revision 4, three Codex review rounds, 13 tasks in six waves, a run-the-code review of the core and of Wave 3, a rehearsal on a copy, a browser pass). Rulings R1 to R17 live in the plan's section 1A; the ones that change what the owner sees:

- **What ends pending (R2, R11, R17).** Only evidence on the lot's own side: the closing entry (a partial close leaves the rest pending), expiry, a newer non-zero holdings row on that side, or a later opening on that side that the engine loads. When tax-lot results are current, a mixed trade's residual opening is read from the engine's own lots; when stale, a mixed row leaves the side pending. A split, a plain BUY against a short, or a TRANSFER_OUT never ends pending. A fill ON the flat date does not count.
- **Pending and expired lots carry no value or gain anywhere (R1)**, in the read model itself (Tax Lots, chat tools, chat summary, security page). Expired beats pending.
- **Disclosure (R6).** One row per reason and side; a short side's figure is short-sale proceeds and is never added to a long cost basis.
- **Integrity (R4, R12, R13, R15).** One pending warning per listed pair, never critical, including an account with no statement book. A closing entry booked to another account is critical only for a certain pure close the engine left unmatched; anything the ledger cannot decide is a warning. New warnings: an exercise or assignment with no price, and a priced one with no stock leg the engine could link.
- **Re-symbol mapping (Q10, R7)** moved to `lib/securities/option-resymbol-targets.ts`, byte-identical (hash-pinned); the repair script re-exports it.

Rehearsal on a copy of the live database (figures in gitignored `docs/private/pending-lots-options-shorts-rehearsal-2026-10.md`): eight option lots move from open and valued to pending (awaiting statement), long stock and ETF lots unchanged, no new critical hit, the Unrealized change equals those lots' former paper result exactly, nothing written. The one short put that becomes pending was confirmed closed at the broker (read-only position check). Four exercise rows in the ledger have no price, so their premiums never moved into the stock basis: now shown as warnings.

Known limits, accepted: a same-side round trip after a statement zero revives older orphan lots on that side until the next flat row (OPEN-10, pinned by a test, fixed by Part 2's per-lot rule); one unmatched row can name both pending sides of a contract (OPEN-11); the Open Lots column is still headed Cost Basis over short lots (OPEN-7).

## 2026-10-27 — An AI account outage never spends an earnings prep retry; the hub says so

Owner request after the credit outage that morning ("we also need a more permanent solution", then "yes i want the visible error in the earnings hub").

- **Ruling (owner):** in the armed-print prepare pipeline, an account-level AI failure (billing, key, rate limit, outage, network, config) books the step `pending` and costs no attempt; the work reruns on its own once the account answers. An article-level or unknown failure counts as before. Same classifier as the research feed (`classifyEnrichmentError`), never a second one.
- **Calls made by Claude:** the rescan stops at the FIRST account failure (simpler than the research feed's two-in-a-row rule; one wasted call per tick per print during an outage, which also detects recovery). A step cut off by the runner's own deadline still counts. The marker clears only when an AI step finishes or fails, never on a plain `pending`. The notice ends "once it's fixed" for billing, key and config, and "once the AI service recovers" for rate limit, outage and network. The notice shows on every week the hub displays.
- **Live repair the same day (owner ran it):** the spent article scans and failed steps from the outage were reset to zero attempts with a backed-up one-off script; the next passes completed them.
- Detail: `docs/reference/earnings-pipeline.md` §An AI account outage waits.

## 2026-10-28 — A late arm gets its preview; the date check retries an AI outage

- **Ruling (owner, option A of three):** a print armed after its regular preview window closed (105 to 135 minutes before the release) still gets its preview, started at arm time, so the worksheet auto-print has the full sheet. Rejected: B (auto-print falls back to the plain sheet; paper without the email's prose) and C (A plus that fallback; Claude's recommendation).
- **Ruling (owner):** the daily earnings-date check gives a day another try after an account-level AI failure, the same rule as the earnings prepare steps (2026-10-27).
- **Calls made by Claude:** the late window opens only after the regular window has closed on the recorded release instant (an armed row is never previewed earlier than before) and closes 15 minutes before the EARLIER of that instant and the slot floor; the window is re-checked just before each late-arm send; only armed rows get it; the kick runs after the arm's prepare pass and through the sweep's own per-candidate path (extracted as `processSweepCandidate`, no second copy of its guards); auto-print passes now take turns in the process; print-watch Go is not wired; the Worker is unchanged. The date-check retry runs once per 15-minute tick while the outage lasts (one fast-failing call each); a non-account failure keeps one attempt per day. `accountFailureOf` now also reads raw `@anthropic-ai/sdk` errors through `classifyAnthropicError`, since the date check uses that client and the research feed's classifier did not recognise its credit error; a client-side timeout stays non-account (else a hanging call retries all day). The three corrections in this paragraph came from an independent Opus review of the first commit.
- **Checked, no change:** price-level extraction has no attempt cap (a failed call retries at the next research sync).
- Detail: `docs/reference/earnings-pipeline.md` §Late-arm preview and §An AI account outage waits.

## 2026-10-28 — A fund's Growth vs Value factor is its style; LIQN stays an outside cross-check

Ruled by Claude on the owner's go ("go ahead with your fix and recommendations"); reversible.

- **The bug.** The factor classifier allowed only Growth or Value, so diversified funds were put on either side at random: SPY was stored as Value and VTI as Growth, though both are Blend in `securities.style`. The 2026-10-08 heatmap fix showed Blend on screen only; the stored value still fed the rate-shock scenarios (`FACTOR_SHOCK_SENSITIVITIES.growth_vs_value`, Growth 1.0 / Blend 0.25 / Value 0) and the factor tilts.
- **The rule.** For an ETF or mutual fund with a usable style, `growth_vs_value` is that style (`fundStyleGrowthValue`, `lib/compute/classify-factors.ts`), whatever the AI says. Stocks keep the AI answer. The prompt now allows Blend for diversified funds. `Blend` joins `LEVEL_COLORS` (slate, the heatmap's colour) and `FACTOR_SORT_RANK` (2.5); in the tilt exposure (`exposureMultiplier`) Blend is 0, on neither side of the axis.
- **Figures that move.** A Blend fund's rate-shock loss on the growth leg goes from 0 (if stored Value) or the full shock (if stored Growth) to a quarter of it. The growth/value tilt total falls by the weight of Blend funds.
- **Stored rows.** `scripts/repair-fund-growth-value-style.ts` (dry run by default; `--apply --acknowledge-repair`; `REPAIR_DB_PATH` for a copy) changes only `factor_source = 'auto'` fund rows. A rehearsal on a copy of the live database on 2026-10-28 changed 29 rows (28 to Blend, one to Growth), then zero on a second run. Live apply is the owner's call.
- **Open.** Several sector and country funds have the static style Blend (utilities, staples, health care, financials). If one is better described as Value, correct the fund style once; the Breakdown, the heatmap and the factor rows then agree.
- **LIQN (liqn.ai), evaluated the same day.** It has real price-measured loadings (its "Dewey" model: per-stock beta to each factor with R², fitted nightly) next to curated baskets whose history applies today's list backwards. It does not cover ETFs, funds, bonds or options, and has nothing for tariff, onshoring, regulatory or international exposure. It is reachable only through the owner's MCP session; no public REST API was found. So it feeds nothing automatically. Its use for now is a manual cross-check of `ai_exposure` and `crypto_adjacent` on single stocks, sending tickers only. A `security_factor_responses` table is built only if LIQN offers an API the Mac can call. The 2026-10-28 check also flagged two labels to review: crypto "Moderate" on SHOP and TLN (no measured crypto exposure), and cyclical "Moderate" on BRK.B (market beta well below 1).

## 2026-10-29 — The monthly spend cap is an account outage; notes reach back 190 days; the late 10-Q stays in the app

The Anthropic account hit its monthly spend cap at 05:07 Eastern. Every AI call answered HTTP 400 `invalid_request_error` with "You have reached your specified API usage limits". The 2026-10-27 outage rule matched only the out-of-credit wording, so newsletter articles were excluded for good, prepare steps failed, both morning prints (ESTA, SILC) spent their five press-release parses (the releases were acquired within a minute of 08:00), the debrief and the afternoon previews failed until the owner raised the cap at about 14:45.

- **Ruling (owner):** this error is an account outage too ("we obviously need to account for this error too going forward"). Both billing pattern lists (`lib/gmail/enrichment-failure.ts`, `lib/ai/classify-anthropic-error.ts`) match it. Print-watch's document parse and first-pass read and the filing summary's sections had no outage rule at all; each now asks `accountFailureOf` and gives back the attempt its own claim took, under the claim-token guard. A dead worker's claim, our own timeout and an article-level failure still count. The Hub notice reads "credit or monthly spend limit is used up".
- **Ruling (owner):** the earnings notes window is 190 days (was 90). Cause: last quarter's earnings note sits about 91 days before the next print, so it was dropped (the 07-30 MSFT note missed the 10-28 preview by one day). One constant, `EARNINGS_NOTES_WINDOW_DAYS` (`lib/queries/notes.ts`), read by the email composer, the sheets and the R2 snapshot; the Worker's `NOTES_WINDOW_DAYS` is pinned to it by `tests/queries/earnings-notes-window.test.ts`.
- **Ruling (owner):** a 10-Q or 10-K filed after the print night (Alphabet, 2026-10-29 morning) is shown in the app only: no email, debrief or push. Design draft: `docs/superpowers/specs/2026-10-29-late-periodic-report-design.md`; not built.
- **Calls made by Claude:** no new filing-summary error class (the column has a CHECK list; a new class needs a table-rebuild migration), so a waiting section keeps `model_error` with the AI-unavailable reason as its text and reads as pending on the panel. The match is one specific phrase, never a bare "usage" or "limit".

## 2026-11-01 — The late 10-Q is read as a follow-up section; Alphabet's 10-Q was missed by SEC listing lag, not filed the next morning

- **Correction of the 2026-10-29 diagnosis.** Alphabet's Q3 10-Q header says `<ACCEPTANCE-DATETIME>20261028202906`: 20:29 Eastern on the print night, before the 21:00 cutoff. EDGAR dates it 2026-10-29 because a filing after 17:30 takes the next business day as its filing date. Replaying the 21:00:45 catch-up poll with today's SEC data and the same code stores it as a companion; that night's catch-up completed with no header failure, so SEC's submissions list most likely did not yet show it. Lesson: read the header acceptance time, never the filing date, when deciding when something was filed.
- **Late periodic report (owner approved the spec defaults 2026-11-01).** After `past_cutoff`, a watch polls every 10 minutes until 16:00 Eastern on the next trading day; Look again runs one poll on demand any time after the cutoff. A filing counts when it is an exact 10-Q or 10-K from the earnings filing's CIK, its header acceptance is after the earnings filing's, its period ended before the print and at most 80 days earlier, and the event does not already hold it as an accepted evening filing. Amendments are ignored. A foreign 6-K filer is not covered (its interim 6-K cannot be told from other 6-Ks by the header); Look again says so.
- **Schema (migration 100, owner approved the shape).** `filing_summary_filings.arrival` (`evening` / `late`, ADD COLUMN, no rebuild: the table's children cascade-delete) and `filing_summary_late_watch`. Every evening reader goes through `eveningFilingSql` / `listFilings` (`lib/filing-summary/store.ts`); `tests/repo/filing-summary-evening-reader.test.ts` fails on a new direct read and on any email, push or Worker file reading the late path. Rehearsed on a VACUUM copy of the live database: 119 filings all `evening`, per-row digest of the old columns and `sqlite_sequence` unchanged, `foreign_key_check` empty, `integrity_check` ok.
- **The evening summary is never re-run or edited**; the late section is its own run (request key `late:<event>:<filing>`), same per-print family and effort, same R1/R9 rules, prompted for what the report adds or changes. In-app only: no email, push, Worker or snapshot field.
- **"AI paused" on a waiting section** comes from the stored reason prefix (`AI_UNAVAILABLE_REASON_PREFIX`), so no CHECK-list migration was needed.


## 2026-11-01 — The QA decision queue (57 findings) ruled by Bot as PM, on the owner's delegation

The owner handed Bot the project-manager role today and, on the bundled queue, instructed: "You make the call or go with recommended actions." The 57 findings waiting on an owner call were clustered by the decision they wait on — 14 themes, 11 one-offs, 10 already decided — and Bot adopted the recommended default in every theme and one-off except the privacy item, which is held for the owner's own word (item 16). Each ruling is Bot's, made for the owner under the delegation, and the owner can reverse any of them. In the ledger the ruled rows carry `decision_resolved` with `decided_by: user 2026-11-01 session (delegated, PM adopted recommended defaults)`; a row whose remaining step is an owner-run repair keeps `disposition: needs-decision` with the guardrail written into its `disposition_plan` (the 2026-10-12 pattern). A live-data repair still needs the owner's go before it writes, as before; everything else here is code.

1. **One print, one number (6 findings).** When the accepted 8-K figure and the vendor feed disagree, the filing is the number — on the hub, the scoreboard, the recap and in chat. Sequencing: chip-and-hold first — until the override is built and has earned trust over one clean earnings week, a disagreement over ~2% raises a conflict chip and holds the auto-recap, so accepted figures do not bypass verify-then-promote straight into a sent recap. Sheet scoring becomes basis-aware (a GAAP-total line is never scored against an adjusted bogey); the scoreboard scores against the curated bogey with the vendor figure printed and labelled; chat's earnings answer folds in the sheet's accepted figures; a Finnhub Refresh rewrites the finnhub-source bogey and stamps its as-of date.
   - **Addendum 2026-11-02 — chip-and-hold built (T1 slice 1).** `lib/earnings/figure-conflict.ts` compares the accepted figure (`actual_value`, stamped `manual_actuals_at`) with the kept vendor figure (`vendor_actual_value`) on the healed event row; nothing new is stored. Disagreement is `|accepted − vendor| / max(|accepted|, floor)`, strictly over `CONFLICT_THRESHOLD = 0.02` (ratio rounded to 6 places), floors $0.25 EPS and $1,000,000 revenue, only metrics present on both sides. Over the line: a warn chip on the Earnings Hub row (both figures, filing vs vendor) and in the live print's recap block, and the AUTO-recap is held: the sweep (`recap-held` skip) and the morning debrief leave the print out. A check that throws holds with the reason "figures not compared". A human releases by sending the recap (the Send recap now nudge and the manual route are never held), or by saving or clearing actuals so the figures agree. Known limit: a stamped print whose vendor figure was never kept has nothing to compare and is clear, as today; the Worker's fallback recap is not covered. Still owed in T1: basis-aware sheet scoring, scoreboard vs curated bogey, chat folding in accepted figures, Finnhub Refresh bogey rewrite, and the filing-wins override that retires this hold.
   - **Addendum 2026-11-05 — basis-aware scoring built (T1 slice 2).** `lib/earnings/basis-scoring.ts` is the one gate: an actual scores against a bogey only when both bases are KNOWN to match (same basis; `na` matches any known basis; the vendor feed matches adjusted and itself, never GAAP; unknown matches nothing). Mismatched or unknown prints both figures with their bases and no delta. The stored actual carries no basis, so `lib/earnings/headline-basis.ts` reads it back: unstamped = vendor; stamped = the print-watch sheet's accepted line that equals the stored EPS (adjusted first, so a promote that fell back to GAAP reads as GAAP); no sheet = adjusted, per the 2026-10-08 ruling. Wired at the Mac recap/debrief scoreboard, the Earnings Hub row and the week-ahead chip. The sheet's own lines were already basis-matched by construction (`expected` is compiled from the same spec as the line's contract; `eps_gaap_q` carries no bogey); that is now pinned. Cannot know basis today and so unchanged: the Worker's fallback scoreboard (no sheet in the snapshot), the callout `vs guide` text (free-text guidance), and the vendor-feed EPS consensus itself (basis unspecified, treated as adjusted by the rule above). Still owed in T1: scoreboard vs curated bogey, chat folding in accepted figures, Finnhub Refresh bogey rewrite, and the filing-wins override.
2. **Leveraged and inverse funds carry their real signed multiple (3 findings, including the queue's only high).** Stopgap first: name-flagged leveraged/inverse funds list as "not modelled" and stay out of the exposure buckets. Durable fix: one signed `leverage_factor`, one enrichment rule, every reader multiplies; sector comes from the tracked index. The migration is shown to the owner before it runs (repo rule), and the held leveraged/inverse list gets one hand-check of signs as part of the build — a sign error would invert a hedge. The same marker feeds the Defense card's missing inverse-ETF handling.
3. **No reaction number is published unless it was actually measured (3 findings).** A reaction prints only from a snapshot captured after the release, anchored on the prior session's close; the recap send gates on the captured snapshot (`captured_at`), not on the clock, with a prompt guard, so a morning recap stops narrating a session that has not opened. The stale-anchored GS measurement is diagnosed, then re-captured. The legacy pre-release-capture rows are authorized for cleanup as an owner-run repair under rehearsal (guardrail on that ledger row).
4. **A monthly macro release is one row, for the month it actually reports (3 findings).** Period-match refusal at enrichment, and the second FRED date — the revision slot — goes on a sync skip list, starting with Housing Starts; the earlier date is the real print, so the fix skips the second date rather than superseding the first. Genuine catch-up double prints (JOLTS) stay off the skip list. The ruling authorizes the stored-row repairs named in the findings.
5. **A level's stored thesis is a fact, not model prose (3 findings).** The thesis is written from the level's own facts (last touch, touch count, direction); the model's sentence stays on the card as a labelled note, checked against the bars, and is never what Accept stores. The generator's failure rate is fixed in the same pass (concurrency cap ~3 with one retry, higher output-token cap).
6. **Gains are computed only on shares whose cost is known (2 findings).** The known-basis rule: unrealized gain is measured on the costed quantity only, and every surface prints "basis covers X of Y shares". Accepted knowing the Accounts table's headline basis figure moves book-wide; it is a display restatement, not a data write.
7. **The totals block and the holdings table count the same book (2 findings).** An option that expired after the sync is explained ("includes N options expired after this sync"), not counted as a reconciliation mismatch, and a live option is never silently dropped from the totals. The diagnosis of the missing option row is code; the valuation carry-forward half rewrites stored `daily_valuations` and is therefore rehearsed, dry-run-first and OWNER-RUN only — never fixer-run (guardrail on that ledger row).
8. **The filing checker confirms what matches; citations stop carrying dates (2 findings).** The checker's mechanical loosenings are adopted (a figure confirms at the precision and phrasing the filing uses — rounding, ranges, the metric named anywhere in the cited sentence), with the headline gate that rides with them; source names are fed to the model without dates and the renderer prints the date from the bogey row. The hard rule does not move: R1/R9 stand, and "Checked" still never means "true". One debt: the new reason-code sentences in `lib/filing-summary/labels.ts` need the owner's wording.
9. **Growth/Value describes the equity sleeve only (2 findings).** Cash funds and Treasuries carry no equity style and are bucketed "Not equity" (the stored rows are cleared by the rehearsed repair); rotation exposure is Growth share minus Value share, with both shares in the tooltip — never both sides counted at 100%.
10. **One sector attribution per page (2 findings).** Portfolio Tilts build from the Breakdown's look-through buckets, so the row, its drill-down and the tilt bar agree. The fund-category fallback applies to funds only: a stock with no sector lands in the one Unknown bucket, and Auto-Classify never stamps a fund category onto a stock.
11. **The filing page is where Run lives; shelf paper is not earnings material (2 findings).** The full filing page offers Run summary whenever a manual Run is available; Today's closed record stays read-only. Routine shelf supplements (424B2, 424B3, FWP, 424B5) are excluded from earnings companions unless the 8-K references them — shown as one collapsed count, never read. Sequencing: both files sit under uncommitted work on branch `filing-cutoff-2100`; these land after that branch does.
12. **Shorts get the same disclosure as longs (2 findings).** Lot coverage extends to shorts. A name held long in one account and short in another shows LONG and SHORT total rows in the Open Lots vocabulary — never one netted TOTAL with a negative basis (the 2026-10-26 pending-lots rule: short-sale proceeds are never summed into a long cost basis).
13. **Chat answers from the whole session (2 findings).** Activity answers report opens, adds, trims and closes (the "opens and adds only" caption is the interim stopgap), and recently expired contracts are listed under an "expired, pending broker confirmation" heading instead of being denied.
14. **Nothing drops out of the digest silently; no filter click is one-way (2 findings).** The digest Preview header and the sent digest's metadata disclose how many articles in the window were never analysed. Unfilter gets a confirm, and "Move back to Filtered" appears on owner-unfiltered cards only, so the AI's filter call is never overridden by a second button. The repair half (re-queueing the cap-failed rows) already ran today under the spend-cap item; only the disclosure remains.
15. **One-offs (10 findings), each ruled as its own recommendation reads.**
    - A date confirm's fold gets a `user_folded` status the reconciler never revives — an accepted exception to the 2026-10-07 revival ruling, and its pinned test is re-pinned.
    - A digest figure keeps its metric's name, and a "beat" must run the right way — one editorial rule on both composers, Worker deployed first.
    - Per-share figures never cross a share class, and the kept row is the class actually held; the stored rows get their repair after the rule.
    - Article linking accepts a distinctive security-name match, with the distinctiveness guard, plus a relink repair for stored articles.
    - The missing transcript desk notes are diagnosis-first: the server log for the fetch window is read before the bounded retry and the honest "note not written" card.
    - The stale macro cache card captions its as-of date and gains a Regenerate control. (Cache staleness, not the closed-day family.)
    - A vendor-agreement chip keeps meaning "vendors agree"; the title and popover carry the app's own "not verified" verdict.
    - A 52-week range extends with the security's own stored closes and prints the quote's as-of date.
    - A closed position's hub shows a tombstone-aware empty state; no position row is invented.
    - The earnings sync scans every symbol that already has a showing row before it may delete one, and a removal reason never blames a vendor that was not asked.
16. **HELD, not ruled: privacy-mode title masking (1 finding).** The finding proposes exempting date shapes and %/bp figures from the title mask. That amends the owner's own 2026-10-26 ruling (this file, 2026-10-26 item 4: chat titles in privacy mode mask their figures). Bot did not adopt the default: loosening an owner privacy ruling needs the owner's explicit word, and silence is not approval. The ledger row stays `needs-decision`, untouched, until the owner rules on it directly.
17. **Already decided; recorded here so the queue stops presenting them as open (10 findings).** The closed-day family (5 findings) was ruled 2026-10-26 (item 1 of that entry: the sync writes no closed-day rows, and existing ones are removed by rehearsed repair), built the same day and repaired that night; the rejected alternative — stamping the last trading day and re-dating the rows — is NOT revived by anything in this entry. Those ledger rows now carry the decision stamp (`decided_by: claude 2026-10-26 session (owner delegation)`); what remains is a spot-check against the live book, then closure. Three findings ruled 2026-10-12 (empty enrichments, macro month naming, recap scoreboard basis) stand as ruled then; their repairs are execution, queued dry-run-first, not new rulings. One finding (the recap viewer) was ruled 2026-10-12 as no viewer change and closes when the earnings-reconcile decision lands. The bar-volume unit was settled 2026-10-12 (round lots, per-security lot size); adopted tonight as an interim: the volume tile and chart readout are labelled "round lots" until the lot-size build lands (stamped on that ledger row's plan).

## 2026-11-02 — Bogey scans look at TMT Breakout only

**Ruling (owner, verbatim):** "as a rule, let's only look for bogeys in TMT Breakout."

**What changed.** The earnings bogey scanner may scan only TMT Breakout articles. Every other source, Vital Knowledge included, is no longer bogey-scanned. Scope is bogey scanning only: article enrichment and summarization are unchanged.

**Why (cost evidence, 2026-11-02).** During a credit-outage recovery the scanner ran 297 scans in one afternoon; 94% returned no numbers and about $20 of API credit went. Over 30 days TMT Breakout had the best bogey hit rate (28%); Vital Knowledge produced 48% of scan volume at a 3.5% hit rate.

**Owner's domain note (timing and batching).** TMT Breakout never sends bogeys more than about 3 days before a print (usually the day of, or 1-2 days before). One TMT email often carries bogeys for several companies at once (a Wednesday print's bogeys can arrive in a Monday or Tuesday email batched with others). So the gate changes WHICH ARTICLES are eligible, never how many events an eligible article is scanned against: per-article event matching for TMT is untouched, and no timing window changed. The timing detail is rationale only.

**Where the gate lives.** `lib/earnings/bogey-scan-eligibility.ts`: `BOGEY_SCAN_SOURCE_SQL` (a predicate over `research_sources rs`) and its JS twin `isBogeyScanSource`, parity-pinned in `tests/earnings/bogey-scan-eligibility.test.ts`. Both scan paths AND it into their article selection: the global scan (`getUnscannedArticles`, `lib/earnings/extract-newsletter-bogeys.ts`) and the per-event rescan prepare step (`lib/earnings/prepare-steps/newsletter-rescan.ts`). A new scan path must use the same predicate.

**How TMT is identified.** By the article's source record (`research_sources.name`, case- and space-insensitive), not the sender string. The registry carries two seeded spellings of the one publication, "TMT Breakouts" (migration 019) and "TMT Breakout" (migration 024; the id-8 row that migration 068 ranks); both pass. Not keyed on id, because test and fresh databases do not share the production id. If the source is ever renamed, update `BOGEY_SCAN_SOURCE_NAMES`.

**Consequences.** Non-TMT articles keep `bogeys_scanned_at` NULL and are simply never selected; no rows were deleted and there is no cleanup migration. Already-queued ledger rows (`earnings_bogey_scans`) for other senders lapse through the existing attempt and staleness rules. The armed-event deep read (`lib/earnings/deep-read-bogeys.ts`) is a separate path that writes a newsletter row, not scan-ledger rows, and was not changed by this ruling.

**Addendum (2026-11-02, later): the armed-event deep read is gated too.** PR #135 left `gatherDeepReadInputs` (`lib/earnings/deep-read-bogeys.ts`) ungated; it read mentioning articles from every source and sent the excerpts to the model for bogey figures. It now ANDs the same `BOGEY_SCAN_SOURCE_SQL` into its article query (no second list). A non-TMT article is never selected, excerpted or sent. When only non-TMT articles name a company, the read behaves exactly like an event with no mentioning articles: no model call, step `done` with 'no preview names the company yet', and an unchanged fingerprint (its inputs are the selected article ids). Nothing deleted. The snapshot's `deepReadArticles` (`scripts/snapshot-state-to-r2.ts`) feeds the Worker's briefing, not bogey extraction, and is out of scope; no Worker copy of this selection exists.

## 2026-11-02 — Four research sources stop being AI-summarized (AI-spend cut); ingestion unchanged

Owner ruling, by voice, 2026-11-02, to cut AI spend: Semi Doped, Bloomberg Odd Lots and TBPN are never summarized. Later the same evening: of Vital Knowledge, only "Vital Dawn" (the early-morning flagship) is summarized; every other Vital Knowledge issue is not. All three stopped sources had zero bogey hits ever. Bogey scanning is a separate build and is not touched here.

- **Mechanism: one gate on the summarizing queue, keyed by source name.** `lib/gmail/enrichment-policy.ts` (import-free) holds the never-summarized list and the Vital Knowledge subject marker. The queue query in `processUnprocessedArticles` carries it as an extra condition (`summarizableArticleSql`), so a skipped article is never sent to the model, never counted as an attempt, and cannot crowd the newest-first window of 20. Articles already waiting simply lapse: no row is deleted or edited, and they stay searchable. No schema change; the existing `allow_off_topic` / `is_relevant` machinery was left alone because neither means "never summarize".
- **Why source identity, not the sender string.** Bloomberg Odd Lots is one source row (one sending address) whose emails carry several display names ("Bloomberg Odd Lots", "Bloomberg", and a named-author form). Keying on the source covers every variant and cannot drift with a display name. Semi Doped has two display forms for the same reason.
- **Ingestion unchanged.** The fetch still stores the raw email. The cleaner expression of "never summarized" was a gate at the model call, not turning the source off.
- **Vital Dawn marker, verified against stored subjects:** every Dawn issue reads "Vital Knowledge: Vital Dawn for <Weekday> <Month> <day>, <year>"; no other issue contains the word Dawn. The match is the case-insensitive phrase "Vital Dawn" in the subject.
- **Worker mirror.** The Worker's cloud fallback fuses fetch and summary, so it carries a byte-identical copy of the policy (`workers/cron/src/enrichment-policy.ts`, parity-pinned): the three sources are not fetched there at all, and a non-Dawn Vital Knowledge issue is skipped before the model call. The Mac ingests them raw. Deploy the Worker with the Mac build.
- **Not covered here:** digest/briefing synthesis spend (a different AI step), and the Vital Knowledge bogey-scan rule (other branch). Reversal is a one-line edit to the two lists.

## 2026-11-02 — Records reconciliation

The GitHub Support history purge is closed. The owner sent the request through GitHub Support on 2026-10-12 (ticket #4851390) and on 2026-10-14 verified that a named pre-rewrite commit link answers 404, which was the item's own confirmation condition. `docs/plans/TODO.md` was reconciled to match: the 2026-10-12 owner-rulings clause and the 2026-10-09 midday-landing clause "GitHub history still holds the account numbers" are struck and annotated as closed. The separate 2026-09-11 decision (`github-purge-leaked-qa-commits`) is unchanged. The 2026-10-12 entry above is not edited. Two further reconciliations in the same pass: the master-roadmap pointer and the item H plan pointer in TODO.md no longer cite `~/.claude/plans/`, which no longer exists on this machine, and the QA ledger burn-down headline is re-baselined to the 2026-11-02 count (150 open, 0 high, of 1,712 findings).

## 2026-11-03 - Recap storage and compose quality (owner-approved review of the last 20 recaps)

- **Replace, don't append.** `earnings_emails` keeps one current body per (event, phase); a later send REPLACES it and the superseded body moves to `earnings_email_versions` (migration 101, `archiveEmailBody`). A recap body holding two "Line-by-line" tables, or the overnight digest, is rejected at compose (`recapBodyProblem`).
- **Data readiness (`lib/earnings/recap-readiness.ts`).** The AUTO recap holds (nothing claimed or composed, retried on the 15-minute cadence) when the recorded actual is withheld by the plausibility gate (`actuals_unconfirmed`), when the composed body is a data-gap placeholder, or while the T+2h reaction snapshot is missing (`reaction_pending`). Chosen over a two-stage flash: the window is already `enriched_at + 4h` on a 15-minute tick, a hold needs no second email or claim row, and it lets go 30 minutes before the window closes so a recap is never silently lost; a send without the reaction says so in its subject and first line. A human's send (nudge, manual) is never held.
- **Cloud bodies come home.** The Worker stores the composed markdown under `cloud-body-earnings-{phase}-{eventId}` (30h) before the sent marker; the Mac sweep fills `sent-by-cloud` rows that have no body via `GET /internal/cloud-earnings-body`. Forward only. Deploy the Worker first.
- **The debrief is not a recap.** Each name's recap row stores a pointer plus its own scoreboard section (`debriefMemberBody`), never the stapled digest.
- **Scoreboard basis.** A vendor-only figure is labelled "vendor feed only (no accepted filing figure on file)" (Mac and Worker mirrors). The reporter recap's type now carries the accepted stamp and the kept vendor figure.

## 2026-11-04 - Morning debrief quality bar (owner-approved; closes the PR #153 deferral)

- **Print window, not leftovers.** The debrief covers last night's after-close prints (the previous TRADING day, so Monday covers Friday) and this morning's before-open prints. A name that missed its own recap ages out (it was a three-day self-heal lookback before; a two-day-old, never-prepped PLTR was narrated on 2026-11-04 with nothing to say). The lookback now only finds stale names so they are NAMED in the log.
- **Content bar per name:** confirmed actuals and a measured reaction (the ONE readiness gate, `getRecapReadinessHold` in strict form: the debrief's reaction hold never lapses by age) plus at least one of captured guidance (a call note whose guidance is not "not given"), a call transcript or a real desk note (an 8-K alone does not count), or a bogey sheet with content. The figure-conflict hold stays (T1).
- **No-send is a valid outcome:** no qualifying name means nothing is composed or sent (`no-qualifying-names`), logged on the existing path (the sweep's `debrief` result and the `last_debrief_outcome` setting, with every excluded name and its missing piece). The day key is not burned.
- **Rendering:** the narration now carries the bogey sheet; the "fill them in live during the call" note is preview-only (a post-print scoreboard gets one plain sentence about dashes).

## 2026-11-04 — A statement's month-end option position is never purged (October 2026 statement import)

**What broke.** `purgeExpiredOptionHoldings` (`lib/mutations/expired-options.ts`) deleted the IBKR month-end option
position out of the just-imported 2026-10-31 snapshot. The October statement was imported on 2026-11-04 and the
contract had expired on 11/02, so the post-commit purge — which filtered only on
`securities.expiration_date < todayET() - graceDays` and **ignored each holdings row's `as_of_date`** — removed the
historical snapshot row along with the stale live rows. The commit reported `newHoldings: 6` and five rows survived.
The month-end total was unaffected (it is anchored to the statement snapshot), but the cash/holdings split absorbed
the position's value and the 10/31 snapshot no longer recorded it. This was latent for every month: any statement
imported after one of its month-end options had expired lost that position.

**The rule.** A holdings row is a claim "on `as_of_date`, this account held Q of X". For a contract that expired
AFTER the snapshot date that claim is TRUE HISTORY, so no purge path may delete it when the row is
statement-sourced. `NOT statementSourcedHoldingSql(...)` is now AND-ed into both branches of the purge. Statement
PREFIXES only, so tombstone cleanup is unchanged (a recon row is quantity 0 and carries no history). The column is
COALESCE'd: `statementSourcedHoldingSql` interpolates bare `LIKE`s, and on a NULL `source_key` every `LIKE` is NULL,
so an un-COALESCE'd `NOT (...)` is NULL and matches nothing — caught by the existing tests.

**Why this is safe, and why the delete was never load-bearing.** Every held-universe reader already filters an
expired contract at read time through the shared `liveOptionExpirationSql` (`lib/queries/holdings.ts`,
`lib/queries/today-holdings.ts`, `lib/compute/hedging.ts`, `lib/compute/scenarios.ts`), added precisely because the
app supports a no-TWS import path where nothing purges; those readers already distinguish the two cases in prose
("the explicit asOfDate branch is a point-in-time snapshot and legitimately shows a contract that had not yet
expired as of that date"). The principle is also already written down in
`scripts/retire-expired-option-holdings.ts`: "statement rows stay as the audit trail — unlike
`purgeExpiredOptionHoldings`, an unscoped delete". And the preserved row does not linger as a current position: on
re-import `reconcileClosedEquityHoldings` minted a live-origin quantity-0 tombstone dated today, so per-pair
"latest" reads the tombstone.

**Ruling checked, not overridden.** `T-PURGE-WIDE` (plan `2026-10-26-pending-lots-options-shorts-plan.md` Task 12,
ruling D3) pins the Eastern-day boundary and the invariant "neither purge path ever turns a pending or expired lot
back into an open, valued one". That invariant still holds with the statement row present; the test's
"(statement rows too)" was a description of the old behaviour, not the ruled requirement, and its two count
assertions were updated with the reason recorded in the test.

**Recovery.** The row was restored by re-running the statement through the route's own lib sequence from a
repo-root script (the packaged app still ran the pre-fix bundled purge): `newHoldings: 1`,
`skippedDuplicates: 194`, no new transaction, security or snapshot. Batch 238's undo was deliberately NOT run — it
would have deleted and re-created 188 transactions under new ids plus a tax-lot recompute to recover one row — so
the restored row is owned by the later batch. After the restore the IBKR 10/31 cash/holdings split matches the
statement's own asset-class breakdown exactly (Stock + Options; Cash + Interest Accruals), which it did not before.

- **2026-11-07 — The signed leverage factor (theme T2, the durable build).** The 2026-11-01 stopgap could only NAME a leveraged or inverse fund; it took no figure in either scenario engine, stayed out of the What-if buckets and out of the Defense hedge book. `securities.leverage_factor` (migration 102, nullable REAL, additive, no backfill) now stores the multiple the fund itself states, SIGNED: +3 for a 3x bull fund, -3 for a 3x bear fund. NULL means "not known", never 1x, and a NULL keeps the stopgap behaviour for that row exactly.
  - **The sign table the owner hand-checked and approved (2026-11-07):** SOXS -3, SOXL +3, UCO +2, TQQQ +3, UDOW +3, MSTZ -2, NVDL +2, UVIX +2, TBT -2. Eight of the nine are derived from the row's own stored fields by `deriveLeverageFactor` (`lib/securities/leverage-factor.ts`); TBT's `securities.name` is blank in the live table, so it comes from `LEVERAGE_FACTOR_SEEDS`, by ticker identity. The seed is consulted only after the name rule finds nothing, so a name that later arrives takes over (and for TBT it agrees).
  - **The derivation rule.** Only a row `isLeveragedOrInverseFund` already flags can get a factor — the stopgap module stays the single flag source and is never forked. MAGNITUDE from the name: a standalone leverage token ("2X", "3x", "-1X", never "DOW30"), else the ProShares house words (ULTRAPRO 3x, ULTRASHORT 2x, ULTRA 2x). SIGN negative on any inverse marker (INVERSE, SHORT/SHRT, BEAR, Direxion's abbreviated BE, ULTRASHORT, or a token written with a leading minus), positive otherwise. The asymmetry is deliberate: an inverse fund always names itself; a bull fund often says nothing. The fund CATEGORY ("Leveraged/Inverse") states neither a multiple nor a direction and is read for neither — it only ever flags. No magnitude means no factor: the row stays NULL.
  - **Beta and the factor compose, they do not overlap.** Beta answers "how does this index move against the market"; the factor answers "how does this fund move against its index". Both scenario engines multiply the move of the thing the row tracks by the factor and floor the result at -100% (a fund cannot lose more than its NAV). The multiply sits BEFORE the option reprice, so an option on such a fund is repriced at the FUND's move, not its index's. The 2026-10-12 rate-hedge ruling is untouched and still runs first: a factored fund that is also an interest-rate hedge fund takes no figure under a rate move.
  - **Reader by reader.** Scenario engines: a factored row is modelled (QA #1 — a 3x inverse semiconductor fund now GAINS in a semis -15% shock instead of printing as the biggest loser; QA #10 — a +2x crude fund moves twice its index). What-if: a factored row joins the beta, sector and factor buckets at its EXPOSURE, market value times the factor, so a long inverse fund subtracts from the sector it shorts; its own money still counts once in Total Value and in the concentration list, because leverage changes the exposure a position carries, not how many dollars sit in it. Defense: a factored row enters the instrument universe with exposure = market value times the factor, so a long inverse ETF carries SHORT exposure (TODO finding (h)) instead of counting as long. In all three, a flagged row with NO factor keeps the stopgap unchanged.
  - **Sector (QA #44).** A leveraged or inverse fund names the index it tracks, so for a FLAGGED row that index decides the sector: SOXS moves from Financials (an AI guess off the issuer) to Technology, `sector_source = 'leveraged_index'`. `TRACKED_INDEX_SECTORS` holds ONE SECTOR INDEX PER ENTRY and today holds one entry (SEMI → Technology); a fund on a broad index (DOW30, QQQ) gets no entry and no sector claim. Only a sector the AI wrote with no `sector_verified_at` stamp is overwritten — the same protection `classify-option-sectors.ts` applies.
  - **Where the pass runs.** `applyLeverageFactors` (`lib/securities/apply-leverage-factors.ts`) is deterministic, idempotent, no AI call and no network: TWS sync Step 2.4 and `POST /api/compute/classify`, plus `scripts/apply-leverage-factors.ts` for a rehearsal (dry run default, `REPAIR_DB_PATH` / `--db`, prints the path first). It also clears a factor off a row that is no longer a flagged fund.
  - **Rehearsal (2026-11-07, on a VACUUM copy; the live database was never opened).** 386 candidate rows, 20 flagged, 9 factors written, all nine equal to the approved table, 1 sector corrected (SOXS), row counts unchanged, `integrity_check` ok, `foreign_key_check` empty, a second apply writes nothing. The 11 remaining flagged rows have blank names and no stated multiple, so they stay NULL — and none of them has ever been held, so no held flagged row is left unsigned.
---

## 2026-11-07 — Privacy-mode chat titles: dates and percentages show, dollars and share counts do not

> **Superseded 2026-11-12:** chat titles are no longer masked at all (see the 2026-11-12 entry below).

**Owner ruling, Option 2 of QA finding `chat-overlay-…-privacy-mode-masks-date` (held since 2026-11-01).** This amends
item 4 of the 2026-10-26 entry above ("chat titles in privacy mode mask their figures", which kept only complete ISO
dates). In privacy mode `maskTitleFigures` (`lib/chat/conversation-title.ts`) now renders **date shapes** and
**percent / basis-point tokens** as written; **currency amounts, share counts and every other standalone number stay
masked**, unchanged.

| Token in a title | 2026-10-26 | 2026-11-07 |
|---|---|---|
| `2026-11-05` (ISO date) | shown | shown |
| `11/5`, `11/05/2026`, `2026/11/05` | masked | **shown** |
| `Nov 5`, `November 5th`, `5 Nov 2026` | masked | **shown** |
| `3.2%`, `-1.75%`, `12 percent`, `8 pct` | masked | **shown** |
| `+25bp`, `40 bps` | masked | **shown** |
| `$12,500.50`, `€5,000`, `$412k`, `3.5M USD` | masked | masked |
| `150 shares`, `1,200 sh`, `10 contracts` | masked | masked |
| `412,000`, `1.2M`, bare `500` | masked | masked |
| `2026` alone (bare year) | masked | masked |
| `450C`, `Q3`, `FY26`, `10-K`, `BRK.B` | shown | shown |

**Why the owner could loosen this.** A chat title is the user's own question text, not a portfolio-derived figure, and
it renders only on the user's own screen. A date carries no figure at all, and a percent is public market data far
more often than it is a return — which puts the old rule against the standing convention that privacy masks the
portfolio, not market data (`memory/feedback_privacy_market_data.md`). The classes the 2026-10-26 ruling was actually
made for — currency, counts and bare numbers — are untouched. Accepted cost, named in the finding: a return the user
typed themselves ("my +12% year") now shows in their own rail.

**Two shapes deliberately left masked.** A **bare four-digit year** is indistinguishable from a four-digit amount, so
`2026` alone stays masked; only a year inside a date shape is shown. A **bare fraction** (`1/2`) is indistinguishable
from a numeric date and is therefore shown — the ambiguity is unavoidable and neither reading is a dollar amount or a
share count, so it falls on the safe side of what this ruling protects.

**Implementation.** One regex, one pass: a leading "keep shapes" alternation (dates, percent/bp) is tried at each scan
position before the figure pattern, and a match there returns the text verbatim. Two passes could disagree about token
boundaries; one cannot. The fail-safe direction is preserved — anything the keep branch does not claim falls through to
the mask, so a shape nobody anticipated is hidden, not shown. Nothing outside title masking changed: no other privacy
surface, no `useChat` transport, no `streamText` route.

**Where this is recorded.** Here. `qa/findings/DECISIONS-PENDING.md` is a generated, gitignored view of
`qa/findings/ledger.json` and has no convention for decided items (a finding leaves `known` only by becoming `fixed`
with a `fix_commit`), so the ledger row keeps `known` plus a dated note pointing at this entry until the PR lands.

## 2026-11-11 — Portfolio Assistant (in-app chat): rulings, the income probe, and what the plan got wrong

Plan: `docs/superpowers/plans/2026-11-11-portfolio-assistant-plan.md`. Working reference: `lib/chat/CLAUDE.md`. Branch `claude/portfolio-assistant-review-7148e7`, one pull request, no merge and no deploy from the build itself.

**Owner rulings (plan 0A).**
1. **O1 stance.** "NEVER give specific investment advice" is replaced by an analyst-colleague stance: state a view when asked, show the reasoning and the main risk, label it as the assistant's read, say what it cannot know. Built as the static prompt's "Your Stance" section in every scope (`lib/chat/system-prompt.ts`; `tests/chat/system-prompt.test.ts` › "every scope carries the analyst-colleague stance (ruling O1)").
2. **O2 additive SDK changes only.** `streamText` and `useChat` stay; only additive options were used (abort signal, cache marks, `prepareStep`, `onStepFinish`, `messageMetadata`, `needsApproval`, `toModelOutput`, `sendAutomaticallyWhen`).
3. **O3 income double count.** A read-only count on a sandbox copy first; the chat tool fixed regardless; the dashboard reader fixed only if the pattern exists in real data. It does (counts below), so both were fixed.
4. **O4 live AI spend.** About US$5 in total, wave 3 only. No live AI call in waves 1 and 2.

**Orchestrator rulings (plan 0B and 0C; all reversible).** D5 no cheaper model for simple questions, thinking unchanged (adaptive, no effort). D6 usage goes to the server log only, allowlisted fields, no table. D7 the summary is not frozen per conversation; the request is ordered so the static prefix caches (tools, static block, volatile block, messages). D8 chat failover stays unwired (the `provider-failover` task owns it). D9 delivery on the branch, one PR. P1 an IBKR scope is a set of accounts. P2 the clamp keeps a narrower account inside a several-account scope. P3 data confidence is whole-portfolio only. P4 the last-step guard keeps tools defined. P5 `create_note` needs the SDK's own approval. P6 fees keep `ABS()` for now. P7 list truncation by fetching one extra row. P8 wash-sale detail never crosses a scope. P9 scope applies to private text too. P10 a chat scope resolves by its scope word. P11 a replay guard on `create_note`. P12 cash keeps its provenance flags. P13 a reinvestment pairs one-to-one with its own dividend. P14 a converted closed-sale figure says how it was converted. P15 every chat log line is allowlisted.

**Rulings made during execution (all reversible).**
- **IBKR stance statement fallback (R2-3).** When the account's latest cash line is a live timing residual, carried, or a price-date mismatch, the stance reads the newest non-live monthly snapshot that has a cash figure, cash and total from that one row, as of its date, when it is no more than 45 days old and its total is above zero (`statementCashFallback`, `STATEMENT_CASH_MAX_AGE_DAYS`, `lib/chat/ibkr-context.ts`; `tests/chat/ibkr-context.test.ts` › "statement cash fallback (R2-3)"). Otherwise the stance is withheld with the reason.
- **`query_risk` window by scope (R6-2).** All Accounts uses the Analysis Diagnostics card's common floor; any narrower scope uses its own history, as the Performance view's risk tiles do (`lib/chat/composite/risk.ts`, `window.rule` says which).
- **Calendar events and newsletter tickers stay visible in a single-account chat.** They are market data. Only fields written against the whole book are withheld there (research `portfolio_relevance`, alert `suggested_action`, briefing text), with a `scope_note`.
- **The evaluation spend rule.** A run cap (`--max-usd`) plus a per-question ceiling (`--max-usd-per-question`). The ceiling is enforced while a question runs: the request is aborted from the server's per-step usage lines. The guaranteed maximum (cap plus one step in flight) is printed before the run, and `--hard-ceiling-usd` refuses to start above it (`scripts/chat-eval/run-golden.ts`). This replaced a whole-question worst-case reserve.
- **The panel footer keeps "does not provide investment advice"** as the app's legal line, although the prompt now states views.
- **`IncomeCard.tsx` and `getCashEstimates` are left in place as dead code** (no importer outside tests). Removal is a TODO item.
- **The research source is spelled "Eliant Capital"** (owner-confirmed) in the prompt and the tool descriptions.

**Income probe outcome (O3, counts only, read-only on a sandbox copy; final counts after the one-to-one fix).** 1,454 REINVESTMENT rows: 1,389 paired with a DIVIDEND of the same gross amount on the same account, security and day; 33 paired with one dividend net of one same-day withholding row; 32 unpaired, counted once as dividend income. 0 rows used twice. 2 days had more than one withholding row on one security, which is why the first net pass, which subtracted the day's total withheld tax, was wrong. Withholding is stored with either sign and is read by magnitude. 53 negative INTEREST rows (interest paid). 96 fee credit rows were noted for the fee sign follow-up; fees are unchanged in this build (P6). Consequence: `lib/queries/income-sql.ts` is the one copy of the rules (`pairIncomeLegs` does the pairing: a reinvestment pairs with one dividend of equal amount, else with one dividend and one withholding row whose magnitude makes up the difference; each row is used once; ties go to the lowest amount, then the lowest row id), read by the chat tool and the dashboard reader (`lib/queries/income.ts`). **The dashboard Income figures change** for any period with a reinvested dividend (no longer counted twice) or margin interest (now a cost, not income), and the Income section gained an "Interest paid" figure (tile and by-account column, `app/dashboard/components/IncomeYieldSection.tsx`). Guards: `tests/queries/income-b3.test.ts`, `tests/queries/chat-tools-income-b3.test.ts`.

**What the plan got wrong, and how it was resolved.**
- **No `ChatTool` type existed** (`CHAT_TOOLS` was `Anthropic.Tool[]`). Task 0 created it as `Anthropic.Tool` plus optional `needsApproval` and `toModelOutput`.
- **The last-step guard cannot force a written answer.** Tools stay defined (P4), so a tool call on step 8 still ends the turn with no text. The note now says exactly that, and the cut-off sentence is what is shown and saved. Settling it needs the wave-3 probe (OPEN-1).
- **The benchmark engine was not used.** `computeBenchmarkComparison` measures the portfolio from raw daily values, so a deposit reads as a return; it takes one account or all; no dashboard surface renders it. `query_performance_vs_benchmark` uses the Performance view's own flow-adjusted equity curve against SPY instead.
- **The 50-row composite caps did not fit the plan's own 6,000-character output cap.** The contract and sale lists cap at 25 rows (R6-7).
- **`getAccountCashLine` reads only the latest valuation row**, so the planned "statement" cash source could not come from it; the separate statement fallback above was added.
- **Built wider than planned:** compact model output (`toModelOutput`) is on all 33 tools, not six; and the evaluation script prices by model id, not by family, because versions within one family are priced differently.

**OPEN items and the defaults built.** OPEN-1 forcing a written last step: note plus cut-off sentence; needs the wave-3 `toolChoice: "none"` probe. OPEN-2 automatic tail caching: top-level mark; `markLastMessageForCache` is tested and unwired. OPEN-3 resuming a conversation under another scope: 409. OPEN-4 the approval continuation is a second assistant row. OPEN-5 a tax-advantaged account's harvest and long-term sections read "Not applicable: this account is tax-advantaged." OPEN-6 decided by the probe: the dashboard income reader changed. OPEN-7 private fields that cannot be scoped are withheld in a single-account chat with a `scope_note`. OPEN-8 a pending note card is lost on reload.

**Final whole-branch review and its fix round (2026-11-11).** Two blockers gave wrong figures. Both came from compaction rounding chosen by key-name matching, which rounded return contributions, an FX value and a scenario share to two places. They are fixed by an explicit per-tool map (`COMPACT_ROUNDING`, `lib/chat/tools.ts`) and a guard that keeps its own list of fields allowed to be rounded and compares text as well as numbers (`tests/chat/tools-output-size-guard.test.ts`). The guard was proven by mutation testing: six planted faults now fail it. Withholding pairing was made one-to-one (`pairIncomeLegs`). A cut-off turn keeps its notice under partial text, both saved and shown. Every summary figure now carries its own label, and the IBKR dashboard prints "not available" instead of 0. Six prompt claims were corrected against the code. 

**Browser pass (2026-11-11, non-AI sandbox).** 12 of 15 checks passed, 1 failed and 2 could not be tested. The failure: a reply stopped during its first step was not saved. It is fixed: the route keeps the in-flight text through `onChunk` and saves it on abort (`7ec87983`). It was confirmed against the live server: the saved row matched the streamed text exactly, and the turn line marked one aborted step with its estimate. The same round fixed client items: Eastern-day conversation dates, error text that never shows the browser's own message, Copy only on a settled reply, and the title set at conversation creation (`da4eecf9`).

**Live check (2026-11-11, on the SYNTHETIC evaluation database; token counts and API costs only).**
- **Model.** On a fresh database the `chat` feature resolves to the workhorse tier's static fallback, so every result below is for that model.
- **Caching.** It works on the fixed prefix and on the conversation tail. The measured prefix (tools plus static block) was 24,564 cache-read tokens in run 1 and 22,938 in run 2, after the prompt changes.
  - Tail reuse was not shown in run 1's cache proof. It passed in run 2, once each run carried its own nonce: turn 2 step 1 read 26,810 against a prefix of 22,938.
  - So the automatic top-level tail mark works, and `markLastMessageForCache` stays unused (OPEN-2 closed on the default).
  - Share of input tokens read from cache in the golden runs: 90.1% in run 1, 90.0% in run 2.
- **Cost of the 18-question run.** Quoted from the two cost-rollup files:
  - run 1: "cost=$1.0618 no-cache-what-if=$3.2660 saving=$2.2042 (67.5%)";
  - run 2: "cost=$0.9013 nocache=$3.0934 saving=$2.1921 (70.9%)".
- **Per question, run 1 against run 2.** Average cost $0.0590 against $0.0501. Average answer length 1,695 against 1,218 characters.
- **Scoring.** The scorer passed 9 of 18, then 11 of 18. The reviewer judged run 2 better on 9 questions, the same on 6 and worse on 3.
- **Prices.** They come from the script's own table, which is not checked against the live pricing page.
- **Not run.** The `toolChoice: "none"` probe (OPEN-1) needs the key outside the app's server and its own owner approval; OPEN-1 stays on its default.
- **What the live answers changed.**
  - Tools gained the figures the model had computed by hand: `query_tax_lots` `totals`, `query_holdings` `by_symbol` and the `currency` / `non_usd` filters, and the `query_twr` `units` block (`074591be`, `6dcd3126`).
  - Each prompt slip was fixed in the passage that should have prevented it (`fb2bfff2`, `092befa2`, `ec5cbf5d`, `2135c782`): scenarios with no matching preset, row arithmetic, the two return figures labelled, empty results, foreign holdings, process narration, internal ids, and closing offers.
  - The fixture and harness defects the run found were fixed (`e7f7ce73`, `a203c643`).
- **Lesson from run 2 (over-correction).** Rules written only as prohibitions after run 1 made answers shorter by dropping evidence; one realized-gains answer named no sale at all. A rule now states what is wanted (name the rows a tool returned) before what is forbidden, and brevity cuts restatement, not evidence.

**Live run 3 (13 questions, same synthetic database).** The cost line, quoted from its roll-up file: "steps 25 turns 13 models {'claude-sonnet-4-6'} cost $0.7901 avg $0.0608 steps/q 1.92", with a cache share of 85.7% and a no-cache what-if of $2.2655. The scorer passed 10 of 13. The reviewer judged it against run 2 as 5 better, 7 the same and 1 worse, with answers 22% longer. The reviewer's verdict:
- better than the starting point;
- run 2 to run 3 is sideways;
- the remaining weakness is figures the model produces itself, mostly a tool problem and partly the model tier;
- another prompt round would move errors around rather than remove them.

Run 2, recounted from its comparison file, is 9 better, 6 the same and 3 worse, as recorded above; the reviewer's prose figure of 10 better does not match the file. Total live spend across the three runs and the browser pass was about US$3.60 of a US$6.50 limit (the roll-up files plus an estimate for the browser pass).

**Changes after run 3, NOT measured by a live run.** These came after run 3 (`query_twr`'s `units` block came before and was measured in it):
- `query_realized_gains` returns its sale rows by default;
- `query_data_confidence` gains an `items` block;
- `query_scenarios` gains an `unmodelled_positions` list and a `left_out` sentence per preset;
- the eval's behaviour counters now scan the whole answer.

**Stop race (`bb2075f7`).** Nothing referenced the `Request` after `POST` returned, so a garbage collection mid-stream could drop the controller that forwards the caller's abort, and a stopped reply then hung with its slot held and nothing saved or charged. The route now holds each `Request` from taking the slot until release. The bug was found because `tests/api/chat-abort.test.ts` failed 8 of 20 runs; its guard "an abort still reaches the route after a garbage collection" failed 5 of 5 without the fix.

**Rulings made during the live check (all reversible).**
- A pending lot's rows keep their cost basis as a record of the opening. The tool's `totals` give pending lots only a count by reason, and no gain.
- Conversation-title percents stay visible in privacy mode, under the existing 2026-11-07 ruling.
- The panel's missing side padding and the clipped conversation dropdown predate the branch and were left alone.
- A "share of the account" answer is accepted on either base (long market value, or account value including cash) if the base is stated in words, pending an owner ruling.
- The market snapshot's outside quote source was not changed. It is an owner decision in `docs/plans/TODO.md`.

## 2026-11-12 — Portfolio Assistant: privacy means data leaving the app; scope limits reads, not what the owner may see

Branch `claude/portfolio-assistant-review-7148e7` (commits `e95bdcce`..`9f82c8af`), on top of the 2026-11-11 entry. Working reference: `lib/chat/CLAUDE.md`.

**Owner rulings and statements.**
1. **Privacy is about data that leaves the app**: email, push, the cloud snapshot, requests to third parties. Inside the chat the owner is the only reader, and the chat had been too private. Built:
   - The chat takes no part in the on-screen privacy toggle. Answers render without `PrivateMarkdown` (`d9eefe0b`); the owner's own messages and the note draft on the approval card show as written (`7cd0d437`); conversation titles show as stored in the menu, header, chips and delete dialog, and the title figure mask is removed (`b852cca1`). Guards: `tests/dashboard/chat-privacy-assistant-answer.test.ts`, `tests/dashboard/chat-privacy-owner-text.test.ts`, `tests/dashboard/chat-rail-conversation-privacy.test.ts`, `tests/chat/conversation-title-render-sites.test.ts`.
   - A scoped chat no longer hides other accounts' data. `query_data_confidence` answers in every scope with the engine's text and dollar amounts, labelled `covers_every_account` with a `scope_note` (`e95bdcce`). Wash-sale detail is given in every scope and names the replacement purchase's account, in `query_realized_gains` and in the Portfolio Context (`e95bdcce`, `a98c32e8`; one reader, `washSaleReplacementAccounts` in `lib/queries/wash-sale-replacements.ts`). A scoped answer also lists `washed_by_purchases_in_this_scope`: loss sales in other accounts washed by a purchase in the scope, never added to its totals (`81d30edf`). Notes come back with their trade's account; briefing, alert and research text written against the whole portfolio comes back with a `scope_note` (`3dd3e4c6`). The static prompt says which results reach past the scope (`a98c32e8`, `81d30edf`).
   - **Superseded:** the 2026-11-07 conversation-title ruling, and plan rulings P3 (data confidence refused in a scoped chat), P8 (wash-sale count only), P9 (other accounts' notes withheld) and OPEN-7 (whole-portfolio fields withheld).
   - **Kept on purpose:** the note approval click (a saved note can later reach an earnings email and the cloud snapshot); content-free logs; the scope rule that tools read only the chosen accounts and the model must not guess at the others.
2. **The chat market snapshot never sends a held ticker outside** (`3870d4ae`, `1a657c2f`). The live fallback asks only for `OUTSIDE_QUOTE_SYMBOLS` (SPY, QQQ, DIA; `lib/queries/market-snapshot.ts`); a custom benchmark is trimmed and upper-cased before that check. A held name always reads the local book; each held row carries `price_as_of` and `price_stale`, and a stale row's move is the book's move on that date, or null. Guard: `tests/queries/market-snapshot-no-held-tickers-outside.test.ts`. This answers the 2026-11-11 TODO owner decision (o1).
3. **`query_holdings` carries `account_value_weight_pct`** (`3870d4ae`): the signed position value as a percent of the scope's total account value including cash, beside `position_weight_pct` (gross exposure). The base comes from `getPortfolioCurrentValues`, the Portfolio strip's reader, through `getAccountValueBaseForChat` (`lib/queries/chat-tools.ts`); the weight is null, never 0, when the value is unknown, zero or negative. When an account's value in the base is dated before the newest price on the rows, `base_older_than_prices` is true and a `date_note` names both dates: the weights can then sum away from 100 for that reason alone (`1a657c2f`). Guard: `tests/chat/tools-holdings-account-value-weight.test.ts`. Answers (o2).
4. **Income** (`a85ad6a3`, `88b70207`, `562b3c57`, `5e00649f`; `lib/queries/income-sql.ts`, read by the chat and the dashboard Income section):
   - Legs are read by MEANING, not raw sign. Importers disagree on a reinvestment's sign: the canonical importer stores a purchase positive, while `vanguard-pdf:` and `vanguard-export:` rows store it negative (the broker's cash effect). `reinvestmentIsPurchase` and its SQL twin `REINVESTMENT_IS_PURCHASE_SQL` read the convention from the row's `source_key` prefix (`CASH_EFFECT_REINVESTMENT_SOURCE_PREFIXES`).
   - A dividend payment pairs with a reinvestment purchase, and a reversal with a reversal, on the same account and security, dated up to 3 calendar days apart (`INCOME_PAIR_MAX_GAP_DAYS`). The amount rules are unchanged: equal to the cent, or the dividend minus ONE withholding row dated on the dividend's or the reinvestment's day; one withholding row serves one pair. A net match needs a payment and a purchase. An unpaired purchase counts as income (its magnitude); an unpaired reversal is left out and counted.
   - **Correction (2026-11-12, `562b3c57`):** the raw same-sign rule from `88b70207` was wrong for the two Vanguard importers above (a reinvested dividend from them was never paired and counted twice) and was replaced the same day. A check on a private copy of real data showed no pair changed, but it could not have shown the defect: no real row comes from those importers. Guard: `tests/queries/income-pairing-sign-convention.test.ts`.
   - `pairIncomeLegs` finds a maximum matching within each account and security: the most pairs, then the smallest total day gap, then the fewest net pairs (gross before net), then the fewest withholdings taken from the reinvestment's day, then the earliest dividends. A first, greedy day-by-day version (`a85ad6a3`) could lose a pair and count that income twice; review caught it. Same-day and nearest still win whenever they cost no pair.
   - A pair is counted once, on the dividend's date, so two adjacent periods never lose or double it.
   - A negative DIVIDEND (a reversal, or a dividend charged on a short position) only reduces income and never hides a reinvestment purchase.
   - Guards: `tests/queries/income-pairing-sign-convention.test.ts`, `tests/queries/income-pairing-maximum.test.ts` (including the negative-dividend cases and a brute-force check over random small books), `tests/queries/income-pairing-date-window.test.ts`, `tests/queries/income-pairing-rf6.test.ts`.
   - A check on a private copy of real data explained every change in the figures. Figures stay out of this public file.
   - Two unpaired groups remain and are data questions for the owner (open in `docs/plans/TODO.md`): a foreign security whose reinvestment is less than its dividend with no withholding row on file, and a cash fund with dividend rows missing.
5. **The conversation menu wraps titles** instead of cutting them to one line (`6cad62d6`; guard `tests/dashboard/chat-conversation-menu-titles-wrap.test.ts`). Four other layout points were left alone for the owner (TODO).
6. **Always the latest version of each model class** (`1d8d8517`, `22a1307c`, `a7b1a7c9`, `d1b9ba80`, `0083d58f`, `e14ee328`, `bb8a3961`, `2405ed1a`, `63aa834c`, `b3858185`, `ec4507bb`, `713c41f3`, `5a610867`). The three model files (`lib/ai/model-tiers.ts`, `lib/ai/models.ts`, the Worker mirror `workers/cron/src/model-tiers.ts`) are registered to the `provider-failover` task; the owner allowed this edit on 2026-11-12.
   - `CURRENT_CLASS_MODELS` names the current id of each ladder class and is also the static fallback, so a fresh database and an empty Worker snapshot get the newest ids. `resolveTier` order: the newest current-generation catalog id of the first ladder class; then the next class; only when no current-generation id on the ladder is left, the newest OLDER catalog id with a one-time warning; then the static fallback unless it is excluded; else `TierUnavailableError`. A dead current id is never retried. A newer catalog id of a class is still followed.
   - A stored Settings override naming an older Anthropic id runs on its class's current id. The filing-summary family picker never falls back to an older version.
   - `lib/claude-request-options.ts` picks request settings by model generation (how to ask for no reasoning, whether effort is accepted); a model newer than the documented ones gets the default request. The print-time extractor uses native structured output instead of a forced tool call. The three features that ask for the frontier tier by name ask for effort high.
   - Output caps were raised to leave room for default-on thinking, and a reply cut off at the cap is treated as a failure. Guard: `tests/repo/ai-output-caps-thinking-room.test.ts`.
   - Failover to the other provider is unchanged (`tests/ai/failover-latest-class.test.ts`).
   - **Still OPEN:**
     - ~~Run `scripts/chat-eval/probe-model-requests.ts` before deploy.~~ DONE 2026-11-12 under the owner's 5-dollar cap (item 8): every request shape was accepted on Sonnet 5.5, Opus 5.5 and Haiku 5.5, the print extractor on Sonnet 5.5 first. The before-deploy hold is lifted.
     - Six web-search call sites still use the older search tool version.
     - Two callers in another task's files keep small caps (`lib/gmail/process.ts`, `lib/research/verify-mentions.ts`).
     - A Settings override naming an older Fable or Mythos id is not upgraded (those classes are not in `CURRENT_CLASS_MODELS`).
     - On an empty catalog a dead static id is still retried once (`lib/ai/generate.ts`).
     - Newsletter level extraction turns an unreadable reply into an empty list, not an error.
     - The other provider's model ids in the failover table were last checked 2026-11-02.
     - Deploy the Mac and the Worker together.
   - The chat evaluation's price table gained the current generation, checked against the live pricing page (`72b6852b`).
7. **Liqn factor data.** Researched (notes kept outside the repo). Recommendation: a small trial before any build. Privacy: public data calls only; never the portfolio x-ray, position sync or basket calls, which would send holdings out. Recorded as a TODO idea.
8. **Live run 4 and what it led to** (owner approved a 5-dollar cap on 2026-11-12; SYNTHETIC evaluation database `eval-v2.db` only; token counts and costs, no real data).
   - **Probe:** `probe-model-requests.ts` accepted every request shape on the 5.5 models; none was rejected. Probe spend $0.40. The newer web-search tool version read about twice the input tokens of the older one on the same prompt.
   - **The 18 golden questions on two tiers** (the chat's normal workhorse tier on `claude-sonnet-5-5`, and a Settings override to `claude-opus-5-5`):

     | | Sonnet 5.5 (4a) | Opus 5.5 (4b) | run 3, Sonnet 4.6 (13 questions) |
     |---|---|---|---|
     | cost per question | $0.0384 | $0.0827 | $0.0608 |
     | average latency | 9.0 s | 15.2 s | 28.5 s |
     | input served from cache | 89.5% | 88.9% | 85.7% |
     | scorer, first count | 14/18 | 11/18 | 10/13 |
     | scorer after the fixes below (`rescore.ts`) | 15/18 | 17/18 | |
     | independent reader | 17/18 (fails Q13) | 17/18 (fails Q11) | |

     Every answer on both tiers finished normally with text; none was cut off or empty. Total run-4 spend $2.68 of the $5.00 cap.
   - **Reader's verdict:** a tie on figures. Opus was somewhat better on tax reasoning (two questions). Sonnet was better on three: it caught the most serious app bug of the run, gave the total that Opus would not, and warned that an empty calendar may be a missing feed. Opus costs 2.2 times as much and takes 1.7 times as long. Both tiers misread taxability the same way, which a prompt fix addresses better than a model change.
   - **Recommendation (the conductor's, pending the owner): keep the chat on the workhorse tier.**
   - **App fixes the run led to:**
     - `query_holdings` short positions (`3187f976`): every broker source stores a short's basis negative, and the tool only computed a gain for a positive basis, so on real data a short showed no gain (and on the fixture, whose short was stored positive, a wrong one). A short's basis is now read as minus its magnitude, and the gain is market value minus the signed basis, the Accounts page formula. It equals `query_tax_lots`' figure for the open lot. A short's `cost_basis` is negative. Guard: `tests/queries/chat-short-gain-and-native-amounts.test.ts`.
     - Transaction amounts (`3187f976`, `b8598b9d`, `7888727f`): `lib/queries/transaction-amount-currency.ts` is the one rule for which rows are stored in USD (the IBKR cash sections, converted at import, and any row with no security); a trade leg is stored native. The chat returns `amount_currency` and `amount_usd`; the Portfolio Context and the IBKR block print a native amount with its currency and its USD figure, or say no rate is on file. The dashboard's Accounts and Security transaction lists no longer convert a USD-stored row a second time. The live ledger held no cash-type row on a non-USD security when checked, so no stored row is relabelled. Guard: `tests/queries/transactions-usd-stored-types.test.ts`.
     - The Portfolio Context prints interest as earned or paid, and a negative dividend as charged or reversed (`3187f976`). Each account line names its tax treatment (`051c3faa`), and the prompt ties taxability to each account's tax treatment, never to its name (`bf3959f6`, `7888727f`).
     - `lib/queries/integrity-checks.ts` uses the "expired, awaiting its closing entry" wording only while a lot is open (`219c244d`; guard `tests/queries/integrity-checks-expired-option-closed-lot.test.ts`). Run 4's "wrong expired option" finding was a fixture defect: the fixture builder skipped the closed-position reconciler that real imports and syncs run, so a stale holdings row stayed.
   - **Evaluation fixes:** the scorer had seven false failures and missed two errors (a taxable account called non-taxable; a harvest pairing that skips the long-term wait). Each check now states the fact it protects; new check kinds `everyMention` and a `notNear` binding; `rescore.ts` re-scores saved answers offline (`702d8ff3`). Fixture version 3 (`eval-v3.db`) and 20 questions (`d822d909`, `5c5ed10e`); its `knownLimits` names the daily snapshots under the statement prefix and the demo seed's own rows.
   - **Open:** `getRelatedOptionTransactions` (`lib/queries/security-detail.ts`) does no currency conversion. Interest rows with no security imported before 2026-09-03 carry no currency and read as USD.
   - **Run 5 on fixture version 3** (normal tier only, `claude-sonnet-5-5`, a $1.20 ceiling; synthetic database): 10 of the 20 questions ran (Q5, Q6, Q8, Q9, Q11, Q12, Q13, Q15, Q19, Q20) at $0.4533 measured, $0.0453 a question, 84.1% of input from cache, 8.6 s average. The independent reader found all 10 right and every run-4 defect gone (IBKR no longer called non-taxable, no harvest pairing advice, the yen purchase in yen, the short's gain at the tax-lot figure, the right expired options, interest paid shown as paid). The live scorer passed 5 of 10. The offline re-score passed 6 once the runner's false abort was removed, and 10 of 10 after the scorer fixes (`c581d4f6`); run 4 re-scores unchanged at 15/18 and 17/18. Not run on the v3 fixture: Q1, Q2, Q3, Q4, Q7, Q10, Q14, Q16, Q17, Q18. The Q11 answer predates the fixture's second reinvestment pair (`9f82c8af`). Total measured spend across runs 4 and 5: $3.13 of the $5.00 cap. No further spend is planned; a full 20-question run on the final fixture is an open item.
   - **Why only 10 fitted:** before each question the runner books the question's cap plus one step in flight at its worst case (the route's 16,000 output tokens plus the input at the dearer rate), and a step can really cost that, so the booking cannot be tightened from measured sizes. Under a $1.20 ceiling no question could start once about $0.45 was spent. The levers are the route's `maxOutputTokens` or a larger ceiling (owner item in TODO).
   - **Fixes run 5 led to:** the runner no longer books a cost-ceiling abort after the turn has finished (`stepMayContinue`), and `--show-answers` saves each tool call's input, output and the compact form the model received (`7b111657`; guard `tests/scripts/chat-eval-runner.test.ts`). The scorer gained a `nearInSentence` binding and fixes for four false failures (`c581d4f6`). The Portfolio Context's wash-sale line says when the replacement account is tax-advantaged, so the loss is disallowed for good (`630824b7`; guard `tests/queries/portfolio-summary-account-tax-treatment.test.ts`). The reader's probable bug (a reinvestment reported unpaired) led to the income sign-rule correction in item 4. The fixture now carries both reinvestment conventions, and its build fails if any reinvestment is unpaired or a purchase is counted as income (`9f82c8af`).

## 2026-11-13 — Portfolio Assistant: the owner picks the model class per new chat; Sonnet stays the default

Branch `claude/portfolio-assistant-review-7148e7` (commits `8fd9e0e4`..`2a8c1d59`). Working reference: `lib/chat/CLAUDE.md` §The model.

**Owner request and approval.** Keep the chat on Sonnet 5.5 by default, and let the owner pick another model class when starting a new chat. This closes the run-4 question (2026-11-12 item 8): the default stays the workhorse tier. The owner approved the plan, migration 103 included.

**What was built.**
1. **Migration 103** (`8fd9e0e4`, `lib/db/migrations/103_chat_conversation_model_family.sql`): `ALTER TABLE chat_conversations ADD COLUMN model_family TEXT;` One nullable column, no default, no constraint, no backfill. NULL means the chat default, so every older conversation resolves as before. Guard: `tests/db/migration-103-chat-conversation-model-family.test.ts`.
2. **A class, never a model id.** `lib/chat/model-choice.ts` (client-safe) offers Haiku, Sonnet and Opus, with Sonnet preselected at mount, on New Conversation and after deleting the open conversation. Pills sit on the new-chat screen only (`79ef21c8`). Fable is neither selectable nor reachable: `tests/ai/no-fable-model-policy.test.ts` now resolves and scans the chat's choice list.
3. **Chosen once, server-authoritative** (`00efab70`, `51c91987`). `POST /api/chat` and `POST /api/chat/conversations` take an optional `modelFamily`; any other value is a 400 naming the valid classes, before anything is saved. The class is stored only on the conversation the request creates. Every later turn reads the class from the row and ignores the body, and no path changes a stored class: the prompt cache is per model, and one thread should not mix models. A conversation deleted elsewhere is recreated on its class (review fix).
4. **Resolution per request** (`8e422093`, `lib/chat/model-resolve.ts`). A stored class resolves to the newest current id of that class through `resolveFamilyOnLadder` (`lib/ai/model-families.ts`, shared with the filing summary). An unavailable class steps DOWN the chat ladder (Opus, Sonnet, Haiku) and the label says so in plain words ("Sonnet 5.5 (Opus not available)"). With nothing current from the class down, the turn runs on the chat default, which may be an older version ("older version in use"). An empty catalog uses `CURRENT_CLASS_MODELS`. **A stored class beats the Settings per-feature override for the chat** (the filing-summary precedent); a conversation with no class runs exactly as before, override included.
5. **Request shape unchanged across classes.** The cache order and the three marks are the same for every class, and there is no failover for any class (`tests/api/chat-model-family.test.ts`).
6. **Label** (`79ef21c8`, `6465ef3c`, `92f42d21`, `2a8c1d59`). A quiet label ("Opus 5.5") sits on its own line under the header controls. The stream's `start` part carries this turn's label as `modelLabel`, and `GET /api/chat/conversations` adds `model_label` per row. A conversation with no class shows nothing extra. Checked at 320, 375, 390 and 1440 px.
7. **Usage log** lines carry `modelFamily` and `modelFellBackFrom` (allowlisted; `tests/chat/usage-log.test.ts`).
8. **Evaluation** (`51a00e42`). `run-golden.ts --family haiku|sonnet|opus` starts the runner's conversations on a class, so a tier comparison needs no Settings override. `probe-model-requests.ts` gains a `chat-haiku` shape (not run).

**Review.** An independent review found no blockers. Two should-fix items were fixed: the phone header squeezed New Conversation onto a second line (`92f42d21`, `2a8c1d59`), and a conversation deleted elsewhere was recreated without its class (`51c91987`).

**Guards:** `tests/api/chat-model-family.test.ts`, `tests/chat/model-choice.test.ts`, `tests/dashboard/chat-model-picker.test.ts`, `tests/ai/no-fable-model-policy.test.ts`, `tests/chat/usage-log.test.ts`, `tests/db/migration-103-chat-conversation-model-family.test.ts`, `tests/scripts/chat-eval-runner.test.ts`.

**Open** (`docs/plans/TODO.md` (o19)):
- ~~A real send on each class has never run; Haiku 5.5's chat request is confirmed from the documentation only.~~ CLOSED by run 6 (below).
- The chat has no excluded-id retry: a model the catalog lists but the account cannot call is not dropped and re-resolved within a turn.
- The chat has no failover to the other provider (existing follow-up F3).
- The Settings override for the chat feature now only affects conversations with no stored class.

**Live run 6** (owner-approved, $0.50 ceiling; a VACUUM copy of the synthetic `eval-v3.db`, a fresh dev server, the UI driven by a browser CLI):
- Migration 103 applied cleanly to the copy at the first request.
- The `chat-haiku` probe shape was accepted on `claude-haiku-5-5`.
- One real message per class through the UI worked, each with the right model id on every step, the right `modelFamily` in the usage log, the right label and the right stored `model_family`: Haiku ($0.0057, 6.5 s), Sonnet ($0.1058, 6.7 s), Opus ($0.2176, 10.4 s). Sonnet was preselected on every new-chat screen. Each class wrote its own cache prefix on its first turn (the cache is per model).
- A second turn on Opus read the class from the row (the body carried nothing new) and read 77,094 tokens from cache across its two steps ($0.0371).
- A conversation with no class ran on the default (`claude-sonnet-5-5`), showed no label, and kept `model_family` NULL ($0.0267).
- Labels survived a reload (from the list route), also at 390 px.
- Measured spend: $0.3938 for the run (one accidental extra Haiku turn included); $3.52 of the $5.00 cap in total across runs 4 to 6.
- **Known limit of live checks through the UI:** the UI path has no up-front cost guard. Only the eval runner books a worst case; run 6 kept its ceiling by measurement, bounded by the route's own limits. This is a limit of the check method, not an app item.

**Follow-ups from run 6.**
- `b042001a`: a conversation created with a class never shows an empty label (see §The model in `lib/chat/CLAUDE.md`). Run 6 saw the Haiku label blank for about one second after send, once. It was not reproduced with stubbed fast, slow and failed first turns; it is now guarded (`tests/api/chat-model-family.test.ts`, `tests/dashboard/chat-model-picker.test.ts`), and its cause is unconfirmed.
- Not a defect: at desktop width the DOM holds a second "New Conversation" button. It is the phone copy, hidden with `display:none`, and predates the picker. It is not reachable by keyboard or assistive technology: the accessibility snapshot lists the button once, and 250 Tab presses never focused it. The browser CLI's click by role hit it in run 6, which is how the accidental Haiku turn happened.
- **Owner ruling 2026-11-13: the desktop controls row is pinned.** It amends the 2026-09-02 layout ruling (option 1) for desktop only: from 768 px the scope chip, title, New Conversation and the model label stay at the top of the messages scroller (`sticky top-0 z-10 bg-canvas`, the gap under its border painted with the same surface, `md:scroll-pt-[4.5rem]` on the scroller so a focused control scrolled into view lands below the row). The phone layout is unchanged. Closes TODO (o20). Guard: `tests/dashboard/chat-mobile-header-controls.test.ts`.
- For the owner (TODO (o20)): at desktop width the rail's controls row, and with it the model label, scrolls away with the messages (pre-existing, by the 2026-09-02 layout ruling).

**Final pre-merge review (2026-11-13).** No blockers. Two should-fix items were fixed:
- `eb5b8190`: the income pairing search had no bound, and a pathological book (many competing withholding amounts in one security) ran for minutes. It now has a deterministic work budget counted in solver steps, never the clock (`INCOME_PAIRING_COMPONENT_WORK`, `INCOME_PAIRING_CALL_WORK`, `lib/queries/income-sql.ts`). When the budget is exhausted it returns the best valid pairing found, and `pairIncomeLegsWithStatus` / `loadIncomePairing` report the (account, security) pairs where that happened; `getIncomeSummary` passes them on as `pairingApproximate`, and one warning names the ids only. A check on a private copy of real data found the budget hit nowhere and every pair unchanged. Guard: `tests/queries/income-pairing-budget.test.ts`. The chat income tool does not surface the flag yet (TODO (o21)).
- `62130659`: the chat's `by_symbol` reads a positive-stored short basis as the rows do. The dashboard reader is unchanged: a counts-only check found no real source writing that shape. The income tool's description now states the 3-day window.


**Small AI output caps (2026-11-13, owner-approved; `2a426eae`, `873e2488`).** Closes the 2026-11-12 item 6 open entry on `lib/gmail/process.ts` and `lib/research/verify-mentions.ts`: mention verification (1,024), newsletter enrichment and its two Worker counterparts (2,048), and the transcript desk note (900) now ask for 16,000, and a reply that stopped at the cap is never kept even when its text parses (verification returns null and the word-boundary set is kept; enrichment throws `AITruncatedError`, which `classifyEnrichmentError` reads as article-level `malformed_output`; the desk note keeps the extractive summary). The log showed verification failing from the log's first day (2026-08-05), so the old cap was too small even before thinking; the rate rose and an empty-reply form appeared after the catalog grew on 2026-10-11. Deploy the Mac and the Worker together.

## 2026-11-15 and 2026-11-16 — Analysis tab deep session: owner rulings, the seam rule reversed, two data repairs

A full diagnosis of the Analysis tab (Workspace, Diagnostics, Performance, Defense, Giving, Trade Reviews) by
independent agents, then fixes with a separate run-the-code review of every wave and three browser passes on an
isolated sandbox. Real figures, row ids and held symbols are in gitignored `docs/private/` and
`data/repair-configs/`; this entry is direction-only.

### The 2026-08-13 seam rule is reversed in part (owner informed 2026-11-15)

- **What was wrong.** The old rule bridged every day whose snapshot source differed from the previous anchor's.
  With a live row nearly every day and a statement at each month-end, every month-end and the day after it were
  carried flat, so real market days were erased from drawdown, volatility, Sharpe and the equity curve.
- **The rule now** (`fetchAnchorSourceSeamDates`, `lib/compute/flow-adjusted.ts`): live rows between two
  statement-grade anchors are never seams; statement anchors are compared with each other only; the first live
  anchor after the last statement and the first statement after leading live rows stay seams.
  `fetchAnchorSourceTransitionDates` keeps the old writer-identity rule for the cash-residual audit only.
- **Known cost, accepted until the Plaid dating fix lands.** The new rule counts a few closed-day steps as market
  moves (a go-live Saturday; a Friday move that lands on a Saturday statement date). Neither rule is the root
  cause: Plaid rows are dated one session late (see below).
- **A correction to a claim made during the session.** "Monthly returns now match the statement" is true of ANY
  rule that bridges nothing between statements, so it is not evidence for the new rule. The evidence is an
  independent holdings-times-price series, which agrees with the new rule's drawdown and not the old one's.
- **Volatility and Sharpe count one return per trading session** (`foldReturnsIntoSessions`, `lib/compute/risk.ts`):
  a closed day's return is folded into the next session, never dropped.

### Plaid rows describe the PREVIOUS session (ruled, planned, not built)

- A Plaid sync on Eastern day D carries the prior session's close: balance and quantities are dated one session
  late and mutual fund prices one session early. The 2026-10-26 note that the sync "stamps the run date on prices
  that are the prior session's close" is right for balances and wrong for mutual fund prices.
- **Owner rulings 2026-11-16:** date Plaid rows on `previousTradingDay(D)` and repair history with a rehearsed
  script (decision 1 = A); the Today page treats only a same-day row as live (E1); a go-live day stays in the
  index and is left out of volatility, beta and Sharpe (E2); a statement import removes leftover Plaid rows on
  its own date (E4: an owner-approved change inside the import pipeline). Rebuilding live-day values from
  holdings times close is NOT approved (decision 20 = not now): a simulation was worse, because Plaid's total on
  the taxable account exceeds holdings plus cash by an unexplained residual. A read-only study comes first.
- The plan needs a Codex review before it is built. It is its own branch.

### Two live data repairs (owner go-ahead "Apply both", 2026-11-15; rehearsed on a copy first; backups taken)

- **Roth December rows, two years.** The annual-summary December row had been stored with year figures in the
  month fields. `scripts/repair-roth-december-snapshots.ts` restated both from the statements.
- **Gift-month returns, taxable account.** Eleven months that contain an in-kind gift were understated because
  the gift was not treated as a flow. `scripts/repair-gift-month-returns.ts` restated them with the convention
  already used for the two 2026 gift months. All eleven now read "consistent" against the ledger cross-check.
- Both scripts refuse to run with no database named. The importer silently skips a corrected snapshot row on
  re-import; that is flagged, not changed (the import pipeline is do-not-change).

### Owner rulings on the tab (2026-11-15 and 2026-11-16)

- **Default scope is Vanguard on every scoped sub-view** (`DEFAULT_ANALYSIS_SCOPE`, `resolveAnalysisScope`,
  `lib/analysis/view-param.ts`). An explicit `?scope=all` still reads every account.
- **Cash and cash-equivalent funds are protection and flexibility.** They stay in every denominator (they dilute
  concentration), appear as one "Cash and equivalents" line, and are never ranked as a position or warned on
  (`splitConcentrationUniverse`). A negative cash balance is borrowing and never dilution. The effective-positions
  figure is shown both ways (whole portfolio, invested only). Defense shows cash on its own line, never inside
  the protection ratio. KNOWN GAP: these lines count cash-equivalent FUNDS held as positions only; a cash balance
  at the broker is not in the holdings universe and is not counted, and every label says so. Adding broker cash
  waits for the Plaid dating fix (decision 31, open).
- **The benchmark is labelled "SPY price return"** and alpha says it is overstated by about the benchmark's
  dividend yield (`lib/compute/benchmark-label.ts`). A total-return series is the real fix, later.
- **Cash deploy: a fund is a candidate only for sectors it holds more than 2% of** (a browser pass found a
  real-estate fund filed under another sector through its sliver), and is filed under the binding sector that
  holds the largest share of the fund. Open: one name can take most of the cash, because the only cap is a share
  of the book (decision 33).
- **Cash deploy** stops at each sector's gap, measures weights net of shorts with options at delta-adjusted
  exposure, reports what it could not place, and lets a fund's sector weights of 2% or less run past target
  (`FUND_SMALL_WEIGHT_TOLERANCE`; no cumulative cap, bounded at 2% of the cash placed through such picks). It
  does not buy back a hedge: each sector's fillable room is the smaller of its net room and its room on the
  LONG-ONLY BOOK (long positions plus the cash being deployed; `measureLongOnlyBook`). The long-only book as the
  denominator is an orchestrator decision of 2026-11-16, reversible: the first build divided long-only dollars by
  the net basis, which puts had already shrunk, so every sector looked full and about half the cash went
  unplaced. Wording names the cause (puts, short positions, short calls).
- **What-if** estimates beta by type when none is measured and says how much of the book is estimated; options
  count at delta-adjusted exposure in sector weights.
- **Scenarios:** a fund that IS the scenario's subject moves the headline; a merely sensitive fund keeps its
  multiplier; a leveraged fund moves its leverage times the headline (single-stock leveraged funds included, as
  an approximation); a custom rate shock moves equities and scales linearly from the 25 bp calibration, and says so. The cap is
  applied per look-through slice (a fund at least 95% in the subject sectors, or matching by industry, category or
  domicile, is the subject as a whole), and an option on a fund is read through its underlying, so it moves with
  the fund. Every rate-sensitive stock falls on a hike in this model, banks included: open.
- **Defense:** the protection ratio measures the long book only; short-side hedges are listed apart; a fund is
  credited by evidence (look-through, else own sector for an equity fund, else not credited); a hedge whose beta
  cannot be measured is credited nothing and listed as not credited (decision 19 = B). Review finding: on the
  real book the unmeasured hedges are long-established sector funds whose history the app has not collected (the
  beta cache covers only names held long in one account, and the fallback needs about 30 synced sessions), so
  the page says "not collected" and shows the count. Whether the own-sector route needs a market beta at all,
  and whether the beta refresh should cover hedge underlyings, is open with the owner (19c).
- **Giving:** "gain avoided" is split by holding period per donated lot (`isLongTermHolding` to the gift's
  transfer-out date), and each period into its gain part and its loss part, so a loss is never shown as a
  negative gain; the parts sum to the old figure to the cent. Short lots cannot be gifted; a deduction-value
  column waits for the tax preparer.
- **AI on this tab:** stay on the current model class (a paid side-by-side test showed the cheaper class slower
  and less consistent); the macro card makes one call a week; no narrative prompt carries a portfolio dollar
  amount; every gateway call writes one `[ai-usage]` log line; stored narratives are regenerated once after deploy.
- **Trade Reviews are on hold** pending their own session. The correctness fixes made here stay.
- **A named scope that matches no account will show nothing** (decision 13b = A), as its own later change.

### Three more data repairs: applied live 2026-11-16 (owner go-ahead "Yes, apply all three")

Run order, with the app quit: one explicit backup; the mixed-trade split (2 rows split, both names); the option
exercise repair (12 rows, priced at the strike); `recompute-tax-lots-v2 --apply --live --verify-idempotent`
(identity ok, second run identical); then the gift's lots through the app's own route handler, acknowledged.
Every script took its own time-stamped backup and a second pass of each found nothing to do. Realized gain by
account, year and term after the run equals the combined rehearsal exactly; integrity and foreign-key checks are
clean; the convention stamp is current. All three had been rehearsed together on a copy and reviewed by an
independent agent that ran the code. The 2021 transfer below is NOT applied.


- **A transfer into the taxable account in 2021 was never imported.** Seven funds and a little cash; the app is
  short the exact share counts for the three still held, and realized gains are wrong for the four later sold.
  The broker kept the original lots. Importing it alone would make realized gains worse, because the engine
  relieves oldest-first while the broker used its minimum-tax method for 2026 sales; it waits for a
  sale-level lot choice in the engine (decisions 29 and 30, open).
- **Option exercises lose their premium** (`scripts/repair-option-exercise-basis.ts`; the repaired row stores
  the STRIKE as its price, since the engine only needs a non-zero price and every screen shows that field as a
  fill price). `computeExerciseLinks`
  links only a row typed EXERCISED or ASSIGNED that carries a price; the importers store an exercise as a
  zero-price close or a corporate action, so the premium is booked as an option loss and the shares sit at the
  strike. Twelve rows are repairable by data; two put exercises delivered as short sales need an engine change.
  After the repair the affected lines match the brokers' own forms. The importers still produce the defect.
- **A trade coded both closing and opening is dropped whole when the broker booked a later same-day sell first**
  (`scripts/repair-ibkr-mixed-trade-splits.ts`). Replayed by timestamp, the long position still covers the trade,
  the engine cannot split it and drops it, and the covering buy is dropped too: phantom open shares in two names.
  The repair splits the row into its closing part and a new `:split-open` row. A plain recompute would instead
  hide the drift behind a synthetic close; never accept that close as the fix.
- **One 2026 gift is assigned to the wrong lots.** The app's own lot-assignment route fixes it; its
  whole-ledger recompute would also absorb the pending synthetic close above, so the mixed-trade repair goes first.

### Open after this session

Reassigning one 2026 gift to the broker's lots; the cost of a lot that came from an option exercise; an open-lot
count below the broker's for one fund; lot drift on one IBKR security; attribution weights over the whole
portfolio; the bank sector's sign under a rate shock; a parity test between `retiredPairsAsOf`
(`lib/compute/period-attribution.ts`) and the reconciler; twenty-five older repair scripts that default to the
live database; eleven raw-SDK AI callers that write no usage line.

## 2026-11-16 — Backup retention: one helper, outside the project folder, rolled automatically

Owner rulings, all of 2026-11-16:

1. Backups live outside the project folder (`~/portfolio-desk-backups`), so an app build never copies them.
2. Rolling is automatic. Each new backup of the live database triggers a roll. The newest 3 stay loose and ready to use; older ones go into that month's archive.
3. Rolling never loses a file. A loose backup is removed only after it is verified inside the archive.
4. All existing scripts move to the shared helper (`takeBackup`, `lib/backup/`) in this round. A repo test (`tests/repo/no-handrolled-db-backups.test.ts`) blocks new hand-rolled copies.
5. The off-machine copy is a USB drive, unencrypted (owner's choice), refreshed by hand with `npm run backup:usb`.
6. Nothing is scheduled. No launchd job was added.

Measured reason for the archive shape: about 32 scripts each took their own full copy before a repair and nothing removed one, so copies piled up to many GiB; the app build also copied them a second time into `.next/standalone`. Consecutive backups are nearly identical, so one stream of many backups compresses about 99% with a long-window zstd, while each backup compressed alone saves far less. The archive therefore holds many backups in one compressed stream per month.

Also found: three copy methods were in use, and the monthly import skill used a plain `cp` on a live WAL-mode database, which can miss writes still in the `-wal` file. `takeBackup` uses `VACUUM INTO` only.

## 2026-11-17 — Bogey scans also read FundaAI "Preview" posts

**Ruling (owner):** add FundaAI previews to the bogey scan going forward. This widens the 2026-11-02 ruling ("Bogey scans look at TMT Breakout only"); it does not replace it.

**Why.** FundaAI publishes a pre-print note with its own model figures for the quarter and the next-quarter guide. Under the TMT-only gate those notes were ingested and summarized but never scanned, so the figures reached no sheet, no deep read and no preview email. It took a hand fix twice: an operator one-off on 2026-11-04 (`scripts/oneoff-funda-bogeys-2026-11-04.ts`) and a hand-entered bogey row on 2026-11-17, a few hours before a print.

**What changed.** The one gate, `lib/earnings/bogey-scan-eligibility.ts`, now passes an article when its source is TMT Breakout (unchanged, any subject) OR its source is FundaAI and its subject starts with "Preview" and a bar (spaces and case ignored, so "Preview | X" passes). `BOGEY_SCAN_SOURCE_SQL` now reads the article row too, so a query that uses it must alias `research_articles` as `a` and `research_sources` as `rs`; all three users already did. The code twin is `isBogeyScanArticle(sourceName, subject)` (it replaces `isBogeyScanSource`). The three readers are unchanged and still share the gate: the global scan, the per-event rescan and the armed-event deep read. No second list.

**What did not change.** FundaAI's other post types (Weekly, Deep, Research, Review, Column) are not scanned. No other source is scanned. The extraction prompt, the extractor versions, the schema and the Worker are untouched (the Worker has no copy of this selection).

**Evidence, measured read-only on the live article list (90 days to 2026-11-17).** The new gate passes 11 of 11 FundaAI Preview posts (about one a week) and 0 of the 77 other FundaAI posts; every TMT Breakout article passes as before. The cost reason for the 2026-11-02 ruling still holds: this adds roughly one eligible article a week, and an article that names no covered upcoming reporter makes no AI call.

**How FundaAI figures are stored.** FundaAI gives its own estimate, not a Street figure. In the earlier FundaAI rows the extractor put such a figure in the whisper slot and left consensus empty, so the Street figure stays the consensus bogey. That is the prompt's behaviour, not a code rule; if a FundaAI figure ever lands in a consensus slot, fix the prompt rather than the gate.

**After deploy.** The global scan looks back 30 days, so it will select the few recent FundaAI previews it never scanned. It calls the model only for one that names a covered company whose print is still ahead; the rest are marked scanned with no call.

**Guard.** `tests/earnings/bogey-scan-eligibility.test.ts`: SQL and code parity over every name and subject, plus an exact count of passing rows so the two sides cannot be wrong the same way.

## 2026-11-18 — Bogey intake: the owner chooses which newsletters the bogey scan reads

**Ruling (owner, part 3 of the five-point bogey intake plan, `docs/superpowers/plans/2026-11-18-bogey-intake.md`):** a per-newsletter switch for the bogey scan in Manage Sources, with three settings: Off, All posts, Previews only (a subject starting "Preview" and a bar, as FundaAI titles a pre-print note). The 2026-11-02 and 2026-11-17 rulings become the defaults; they are not withdrawn.

**Where the rules live.** The `settings` row `bogey_scan_sources`, a JSON object keyed by `research_sources.id`: `{ "<id>": "all" | "previews" }`; an id that is absent is off. No schema change, no migration. `lib/earnings/bogey-scan-eligibility.ts` is still the one gate: `getBogeyScanRules(db)` reads the rules, `setBogeyScanMode(db, sourceId, mode)` writes them, `bogeyScanSourceSql(db)` is the SQL predicate (aliases `a` for the article and `rs` for the source, as before) and `isBogeyScanArticle(rules, sourceId, subject)` its code twin. `BOGEY_SCAN_SOURCE_SQL` and the name constants' role as the gate are gone; the default names stay as `DEFAULT_ALL_SOURCE_NAMES` and `DEFAULT_PREVIEW_SOURCE_NAMES`. The three readers (global scan, per-event rescan, armed-event deep read) call `bogeyScanSourceSql(db)` and still share the one gate. Route: `GET` / `PUT /api/research/bogey-scan-sources`.

**Defaults and bad data.** With no row, or a row that is not a valid rule map (unreadable JSON, not an object, a key that is not a plain positive integer, a value other than "all" or "previews"), the rules come from source names exactly as before: every TMT Breakout spelling is all posts, FundaAI is previews only, everything else is off. One content-free `console.warn` says so. Never "scan nothing" and never "scan everything" by accident. A stored empty object `{}` is valid: the owner turned every source off.

**Ids, renames, deletes.** The first save writes the whole resolved map, so the name defaults become id-keyed from then on and a rename keeps its rule. Before that first save, renaming a default source drops it from the defaults (accepted). A rule for a deleted source is ignored and is not carried into the next save. A new source starts off. Source ids are `AUTOINCREMENT`, so a deleted id is never reused.

**A change is prospective.** Nothing is re-read when a switch changes. The existing automatic readers follow it on their next run: the global scan's 30-day look-back picks up a newly enabled source's unscanned articles, and the armed rescan and deep read see the new article set. Turning a source on can therefore make an armed print's deep read run again on its next pass (its inputs are the selected article ids); that is accepted. No new automatic AI path is added.

**Guards.** `tests/earnings/bogey-scan-eligibility.test.ts` (defaults, unreadable and wrong-shape rows, first save materialises the defaults, rename keeps the rule, deleted id ignored, SQL and code parity with an exact passing count, empty rules pass nothing) and `tests/api/research-bogey-scan-sources.test.ts`.

## 2026-11-18 — Bogey intake: the other four parts, and a ticker named only in the title

**Ruling (owner):** build all five parts of the intake plan (`docs/superpowers/plans/2026-11-18-bogey-intake.md`), ship before the PANW print ("there's enough time to do the app rebuild"). Landed as PR #189 `43b5e52d`, deployed from `df16c869` the same afternoon.

**What was built besides the switch (entry above).** A not-read list with a one-click read on armed Hub rows; the edit box reads a pasted note or a dropped file into the empty boxes for checking before Save; the Import tab offers the bogey reader for an image, and for a PDF the statement reader classed as not a statement; typed figures accept ordinary wording.

**Found while building: a ticker named only in the title was invisible.** Every reader tested the article BODY for the ticker. Previews often name the company only in the subject ("Preview|NVDA FY27Q3: ..."), so the global scan skipped exactly the 2026-11-11 FundaAI NVDA preview that started this work, even after the FundaAI gate change. `articleNamesSymbol` now tests subject and body for every reader; the deep read already did.

**Rules that are not obvious from the code.**
- The read route writes nothing. A suggested label carries the Eastern day AND time, because the manual Save overwrites the row with the same label: two reads on one day under one label had silently replaced the first saved sheet (wave-2 review).
- A read never fills a watch line whose unit differs from the row's, and never fills a 0 expected move.
- The not-read list ranks articles whose title names the company first: daily market wraps that mention a name in passing had filled the cap of 10 and hidden the real preview.
- `readDeskFigure` refuses a comma that does not group thousands ("3,35B" had read as 335B) and a doubled sign ("(-0.12)"). This reverses the plan's original A4 pin ("1,2,3" → 123); the plan records the reversal.

**Declined:** holding an Import-tab upload for review before it is filed (the Hub upload already files directly and names every print it filed to); a general multi-company paste box.

**Not exercised live:** the one-click read writes to the live database, so the owner's first click is its live check (TODO live watch). The read route was exercised live once after the deploy with an invented-figure note; it wrote nothing and aligned the ARR line to the existing line.

## 2026-11-23 — Analysis exposure review: first four fixes (no figure in January, leverage in exposure, Defense double leverage, option exposure in USD)

**Source.** A code review of the Analysis tab's exposure figures (17 findings). This entry covers the four fixed without a new ruling. The exposure base (net and gross over what), Breakdown percentages on a net-short scope, Cash deploy's leverage rules and the one definition of "gross" still wait on the owner.

**The January year-to-date money-weighted return shows no figure.** A year-to-date window opens on 1 January with no end date, and the end falls back to the latest statement month-end, 31 December: on or before the opening. The flows were then the same value out and in on one day, the net present value was zero at every rate, and the bisection fallback returned the midpoint of its search range (about +450%). Now: a terminal date on or before the opening date has no money-weighted return, per account and for the whole scope; `solveXirr` returns null unless at least two dates carry a nonzero net flow; `bisectionFallback` never returns a midpoint for a function that is zero at both ends. **Published figure changed:** `PortfolioXirrResult.xirr` is `number | null`; the whole-scope headline used to read 0% when no rate solved (`?? 0`) and now reads no figure. Per-account rows that solved are still returned. Guard: `tests/compute/xirr-ytd-january-no-figure.test.ts`.

**A leveraged or inverse fund counts at its signed factor in exposure.** `resolveHoldingExposure` (`lib/compute/exposure.ts`) applies `resolveLeveragedExposure`, the reader What-if already uses (ruling 2026-11-07): a fund's market value times its factor, an option's delta exposure times its underlying's factor. A flagged fund with no usable factor is left out of net and gross and counted (`leveraged_unmodelled_count`, `leveraged_unmodelled_market_value`); it stays in `total_market_value`. **Published figures changed:** the Diagnostics net/gross badge and the earnings cockpit's family exposure, for a book holding such a fund. `exposureForHolding` still reads no leverage; the two allocation readers in `lib/queries/analysis.ts` still call it (OPEN: they move with the Breakdown base fix). Guard: `tests/compute/exposure-leverage-fx.test.ts`.

**Defense no longer applies a fund's leverage twice.** The orchestrator multiplies a leveraged fund's exposure by its factor, and the beta route then multiplied by the fund's own measured beta, which already carries that leverage; an inverse hedge scored negative. `creditAtResolvedBeta` takes the factor already applied and credits notional times (measured beta divided by the factor), the tracked index's beta. Ruling 19 = B stands: an unmeasured beta is credited nothing. With no usable factor the beta is used as measured. Known and left: a measured beta whose sign disagrees with the stored factor still gives a negative credit. Guard: `tests/compute/hedging-leverage-beta-and-fx.test.ts`.

**Option delta exposure is in USD.** `computePortfolioGreeks` stays native. `getOptionExposureMap` converts delta exposure at the underlying's rate; Defense converts its Greeks-path exposure at the underlying's rate and theta at the option's rate, locally. Never add a conversion inside `lib/compute/options-greeks.ts`: both readers would then convert twice. `perValueDollar` is delta times spot over the option close with no division by the rate (the rates cancel in one currency). No held position was affected. Guards: the two test files above.

## 2026-11-23 (evening) — Data freshness first: exposure over net worth, "Positions as of", Vanguard's own price, money-market rows

**Owner direction.** "Everything we build relies on the data being up to date and accurate. Nothing else matters if it isn't." Analysis work targets the long-term Vanguard accounts; the IBKR account turns over on most days and is rarely analysed there. For IBKR the owner asked only that the page show clearly how old the data is. The closed-position shrink guard is left as it is.

**What prompted it.** A read-only check against the broker showed the app counting positions the owner had closed that day: the sync wrote the real positions, but the closed-position reconciler's 50% shrink guard (`lib/mutations/closed-equity.ts`) saw the count more than halve and wrote no zero rows, so the earlier rows stayed "latest". Net worth was right (it reads the broker's own account value). A plain "last synced" time would have read "today".

**"Positions as of" (trust strip, first cell).** `getPositionsFreshness` (`lib/queries/positions-freshness.ts`) reads the rows the Analysis readers count as held and reports, per account: the newest live date, live rows dated before it ("not in the latest sync, still counted as held", tone bad), and rows that still come from a statement (bonds and money-market funds on a Plaid-fed account; normal, and named in the cell). Words live in `lib/ui/positions-freshness-label.ts`. The cell shows the OLDEST live row counted, never only the newest. The strip no longer shows the previous scope's checks after a scope change.

**Exposure divides by net worth (planner ruling, reversible; the owner was asked twice and has delegated open rulings).** `getPortfolioExposureSummary` now divides net and gross exposure by `getPortfolioCurrentValues(...).totalValue`, the Portfolio strip's figure, through one pair of helpers (`exposureShareBase` / `exposureShare`, `lib/compute/exposure.ts`). Net worth is not rebuilt from holdings plus cash-fund rows, because on a Plaid-fed account those rows can be a month old. Cash-equivalent funds and broker cash carry no exposure; they are in the base only. No ratio is shown when net worth is missing, zero, negative, or 5% of gross exposure or less (`NEAR_NEUTRAL_NET_SHARE`). The summary reports long and short exposure apart. The badge, the chat options tool and the Breakdown's "Net exp %" all read the same helpers; the Breakdown's net-exposure column sums to the badge's net ratio.

**Breakdown.** "Net exp %" is over net worth and reads leverage (`resolveBookRowExposure`), so a bucket's sign is the sign of its exposure. The "%" column stays a share of net holdings value, because a pinned rule ties it to the Fixed Income card's bond allocation; it shows no figure when that total is zero or negative. A leveraged fund with no usable factor is left out of exposure, stays in Value and "%", and is counted in a caption line.

**Vanguard's own price fills a missing day.** The Plaid sync now keeps Vanguard's price for stocks and ETFs as well as mutual funds (`institutionPrices`, `lib/plaid/map-holdings.ts`). This is a broker price for a Vanguard holding, not a third-party source. Precedence is unchanged: a `tws` or statement price on the same date always wins, and every TWS writer replaces a `plaid` row. A stock or ETF price is dated on `previousTradingDay(runDay)` (`lib/calendar/market-holidays.ts`), whatever Plaid's as-of date says: the read is taken before the open and describes the previous close, and the as-of date was measured one session early on fund rows. A stock or ETF price is stored only from a read taken before the regular open on a trading day (`isPreOpenRead`, `lib/plaid/refresh.ts`): that is the one window in which "describes the previous session" is measured. A forced read later in the day or on a closed day stores no stock price and counts it (`equityPricesSkipped`); a price is never given a guessed date. Mutual-fund dating is unchanged until the session-dating work moves it with its history repair. Options and bonds get no Plaid price: no real payload was available to prove their price basis.

**Money-market rows follow Plaid's daily balance.** A fund Plaid folds into cash still feeds the snapshot's cash figure unchanged, and its own holdings row is refreshed too, but only onto an existing security that `isCashEquivalentSecurity` calls a cash equivalent. `daily_valuations` already leaves such rows out of holdings, so the account total, holdings and cash are identical with and without the row (named conservation test, `tests/plaid/money-market-balance.test.ts`). A fund Plaid stops reporting by ticker gets a zero row and reads zero; a fund whose current row is the statement's, and that Plaid never names, stays at its statement value until the next statement.

**Plaid session dating: reviewed, not built.** An independent review of the dating plan returned REVISE. Changes taken: an "unchanged figures" signal is a per-account suspicion shown on the trust strip and never a reason to skip a write; the statement-import cleanup, the Today reader's live window and the go-live exclusion are release requirements, not later work; no gate may leave the daily sync silently off; the history repair works from a private manifest with all-column hashes and is accepted by reconciling against statements, with correlation and volatility as diagnostics only. The revised plan is in gitignored `docs/private/`. The live history repair needs the owner's go-ahead after a rehearsal on a backup copy.

**Not verified.** No real Plaid payload was read: whether the Treasury money-market fund arrives by ticker, and what session a read taken outside the morning window describes, are unproven until the first sync on the new code. The sandbox pins every environment key empty by design, so a rehearsal against the real feed needs the owner's say.

**OPEN.** Whether gross should net a stock against its own options per name. A tiny positive holdings total can still print a very large Breakdown "%". The near-neutral test compares net worth with gross exposure; comparing with gross market value is the other reading. The earnings cockpit's family exposure does not apply the cash-equivalent zero rule. Carried from the entry above: the chat return tool's blank headline with no reason text, and a Defense beta whose sign disagrees with the stored factor.

## 2026-11-24 — Analysis exposure review: the ten remaining fixes, and two owner rulings

All ten were re-run against the code of the day with synthetic positions before any fix; each fix has a test that failed first. Figures in this entry are synthetic.

**Owner ruling: Cash deploy never suggests an inverse or leveraged fund.** No flagged fund (`resolveLeveragedExposure`, `lib/compute/leveraged-fund.ts`) is ever a pick: held or watchlist, any factor or none, and an option on one. Counting follows What-if's row rules (2026-11-07): a flagged fund with a usable factor counts in sector dollars at market value times its signed factor while the scope total keeps plain market value; one with no usable factor is left out and listed (`leveragedFundsNotModelled`, shown as a count on the card). A long inverse fund is a negative contribution: it never enters the long-only book and has its own short-held cause word ("inverse funds"). Cash conservation, stop-at-gap, the small-weight tolerance and "never buy back a hedge" are unchanged. Guard: `tests/compute/cash-deploy-leveraged-funds.test.ts`.

**Cash deploy hides expired options.** Its holdings and watchlist queries now carry `liveOptionExpirationSql("s")`, as What-if's did. Guard: `tests/compute/cash-deploy-expired-options.test.ts`.

**Owner ruling: one meaning of gross.** Net each NAME first, then add up the sizes. A name is a security's shares in every scoped account plus every option on it at delta exposure (`exposureNameKey`, `nameNettedExposure`, `lib/compute/exposure.ts`). Long is the sum of the positive names, short the sum of the negative ones, gross is long minus short. A covered call shrinks its stock; a stock long in one account and short in another nets. A leveraged or inverse fund is its own name at its factor-adjusted exposure and is not netted into the index it tracks; an option on that fund nets with the fund. An option whose underlying has no securities row is its own name. Names are keyed by security, so two share classes of one issuer are two names. Net is unchanged everywhere. Readers: the Diagnostics badge, the chat options-book tool and Defense's net and gross all call the one helper. Defense applies it over its own universe, which leaves bonds out, so the two figures match only for a scope with no bond. Defense keeps `longExposure` and `shortExposure` with their old meaning, because the protection ratio's denominator and a pinned identity read them; the name-netted long and short are the new `nameLongExposure` / `nameShortExposure`. The Breakdown's per-row long and short net each security across accounts inside the row; an option stays in its own bucket. Concentration and the risk top-5 keep market value per position on purpose, and their labels now say "gross market value". Guard: `tests/compute/exposure-gross-netted-by-name.test.ts`.

**An unpriced short is valued at its basis.** `HOLDING_VALUE_USD_SQL` now lives in `lib/compute/exposure.ts` as the one copy and reads `COST_BASIS_FALLBACK_SQL`: the basis is used only when its sign matches the quantity's (a short stores a negative basis, so the old `> 0` test valued it at zero; a long with a negative basis, or a short with a positive one, is a data error and is still valued at zero). The Breakdown, the factor heatmap, the chat allocation tool, the drill-down Concentration and Defense all read it. In the sector view a row valued at zero that still carries exposure has that exposure split by sector (an option through its underlying), so the Breakdown's net-exposure column sums to the badge again. Guard: `tests/compute/exposure-unpriced-short.test.ts`.

**Expiry day after the close.** From 16:00 Eastern to midnight on its expiry day a contract is still held but has no Greeks; it used to fall to the 2.5-times-value fallback. `exposureDelta` (`lib/compute/options-greeks.ts`) returns the end-of-life delta (one in the money, zero out of it) when the underlying is priced; Diagnostics and Defense read it. The Greeks card still says expired. With no underlying price the old fallback stays. Guard: `tests/compute/exposure-expiry-day-close.test.ts`.

**A custom sector scenario reads an option through its fund.** The custom engine's sector leg and beta now use `equityIdentity` (exported from `lib/compute/scenario-recipes.ts`), as the presets and the rate leg already did; the disclosure line names a fund held only through an option. Presets are unchanged. Guard: `tests/compute/scenarios-custom-sector-option-look-through.test.ts`.

**What-if clears a stale result** on a failed run and whenever a leg is added, removed or edited. Known gap: a run already in flight when a leg is edited still shows its result when it returns.

**Attribution bridges seam days.** `computeBetaForPeriod` reads `fetchAnchorSourceSeamDates` and drops any session pair whose half-open interval holds a seam from the regression, the portfolio compounding (with its flows) and the benchmark compounding; `decomposedReturn.seamDaysBridged` is shown on the card. CHANGES A PUBLISHED FIGURE: beta contribution, alpha and the decomposed return move for any window holding a seam, which under the 2026-11-15 rule includes the first live anchor after an account's last statement. Guard: `tests/compute/period-attribution-seam-and-base-session.test.ts`.

**The window's base session.** `baseSessionOnOrBefore` (`lib/compute/performance-window.ts`) is the last benchmark close on or before the opening date, at most seven days back. The base row is accepted by content (the rows from the opening date on must equal the window's own rows), so a window opening on a Sunday or after a Monday holiday starts on the prior Friday close too. The equity curve (`loadPerformanceCurve`, `lib/compute/equity-curve.ts`, read by the Performance view and the chat tool) and attribution start there, so a window that opens on a closed day (year-to-date always does) keeps its first session. The first-statement floor still wins. The base-day row is used only when it is a full-coverage day that leaves the window's own full-coverage days unchanged; otherwise the old behaviour stands. `chainStartDate`, `computeTwr`'s window and the two TWR branches' one-day difference are untouched. CHANGES A PUBLISHED FIGURE for those windows. Guard: `tests/compute/equity-curve-base-session.test.ts`.

**TWR across a missing statement month.** A Modified Dietz month whose opening value is dated before the previous month-end is now one Dietz period over the whole span, in the single-account and the aggregate path, and the result is marked partial. Flows inside the gap come from the ledger, minus what `carriedDeposits` and the carried in-kind legs already hold, so nothing counts twice. When the gap ends on a December annual-summary row, every flow of the span comes from the ledger only; the annual row's year-total-minus-statements figure is not used there (an independent review found the first version counted a gap deposit twice in that case). A Modified Dietz period whose average capital is zero or negative now prints no figure and marks the result partial, in every period. The stored-returns branch keeps its figure and now marks a window partial when a month inside it has no row. A scope with every month present returns byte-identical output (pinned). CHANGES A PUBLISHED FIGURE only for a window holding a missing month. Guard: `tests/compute/twr-gap-month-dietz.test.ts`. Not handled: a gap that opens before the window through the aggregate prior row does not read a partial month's stated deposit that has no ledger row (the old code lost it too); inside a gap that ends on an annual row a flow that exists only as a statement figure is dropped; a month's own stated deposit inside a gap keeps a half-span weight.

**OPEN.** The chat system prompt still calls `position_weight_pct` a share of "gross exposure"; it is gross market value. The Defense narrative's prompt input `grossExposurePctOfLong` now reads the name-netted gross, so cached Defense narratives may report drift until regenerated. After the close on expiry day a deep in-the-money call has a delta but no volatility source, and Defense's stock-equivalent test refuses it. Neither the Cash deploy nor the What-if holdings query filters matured bonds.

**How it was checked.** Each fix test-first; an independent reviewer ran what-ifs against the combined diff and found five defects, all fixed before landing (the annual-row double count, the Sunday opening, the wrong-sign basis, the negative average capital, and two comments that overstated Defense parity); a read-only before-and-after run on the live book explained every moved figure (figures in gitignored `docs/private/`). Seen there: long options the daily Vanguard sync carries with no price and no cost basis are valued at zero while their delta exposure is real; the sector view now spreads that exposure instead of dropping it, and the unpriced rows themselves remain a data gap.

## 2026-11-24 (late) — Gains at risk: a new Analysis view, and betas from true daily closes

Owner question: "if the market falls another 5% by year-end, how much of this year's gain do I give back, and what would change that?" Defense's hedge ratio, the exposure badge and Scenarios each answered a piece on a different base. Design: `docs/superpowers/specs/2026-11-24-gains-at-risk-design.md`; plans: `docs/superpowers/plans/2026-11-24-gains-at-risk-step1.md` and its addendum. Figures in this entry are synthetic or public market measurements.

**What it is.** `view=gains` on Analysis. A driver index (SPY, QQQ or VTI) is moved over a sweep at a valuation date; every held position is repriced; the page shows the book's result, the positions that lose and the offsetting positions, as a share of the year's dollar gain. Step 1 shows a fall only. Trial hedges (step 2) and candidate comparison with a single-name driver (step 3) are not built.

**Owner rulings.**
- The year's gain is every account together, whatever scope is stressed; this page's default stress scope is "all" (a stated exception to the Analysis default). The label is exactly "Year's gain so far"; no copy says what the figure is used for.
- Money moved out of an account is a withdrawal wherever it went; nothing that happens to it afterwards counts.
- An unpriced option is priced by the model from the broker's volatility for the underlying, flagged, and the owner can type its real price (page state only, never stored). With no volatility on file it is listed and the owner's price is the only way to include it. The default volatility constant is never read.
- No estimate. A name is the driver, a fixed row, a leveraged or inverse fund on a measured tracked index, measured from daily bars, or has "no measured link" with a reason.
- Two cases. Measured: each name at its measured beta; a name with no measured link has its underlying held unchanged while its options still reprice for time. Selloff: every stock, ETF and fund moves at least one-for-one with the driver (a negative measured beta is not protection; an inverse fund still offsets). The selloff case is labelled an assumption.
- The owner's own figure for a name wins in both cases and reaches every option on it (`betaOverrides`, keyed by the underlying's security id, bounds -5..5, page state only). On a leveraged fund the figure is the fund's own move.

**The year's gain** (`computeYearGain`, `lib/compute/year-gain.ts`): value now, minus each account's statement total for Dec 31 of the prior year, minus net external flows up to that account's own value date, in dollars (`fetchNetFlowsUsdByDate`; `fetchNetFlowsByDate` is unchanged). No figure when a Dec 31 statement total is missing, a current value is missing or dated before the year, or a flow cannot be converted. The statement cross-check reports agrees, differs or not-checked with a reason; it never reads "agrees" when a month's flows have only the ledger behind them, and "differs" withholds the gain-given-back ratio. The brokerage account's figure was reconciled by hand to the broker's own opening value, closing value and withdrawals (evidence in gitignored `docs/private/`).

**Repricing at a date** (`repriceOptionUnderShock`, two optional fields): volatility is solved at today's time to expiry and the option valued at the later date; a contract expiring on the date is worth its exercise value at the moved price; one expiring before it takes the worse for the owner of the two timing cases. With neither field the result is byte-identical (pinned). A valuation date of today means the current instant; a later date means that day's close.

**Why the betas were rebuilt.** The first run on the real book gave implausible links. Causes, each measured: stored `prices` rows from the broker sync are sync-time snapshots (often mid-session, some stamped with the previous close, sessions missing), which shrank every beta 15 to 20 percent against true closes; the fallback estimate covered about half the book and was contradicted by the data; one unadjusted split dominated a regression; the one-year window was regime-dependent. The benchmark table can also hold copied snapshots after a failed fetch.

**The beta rule now** (`computeDailyBarRegression`, `lib/compute/security-regression.ts`; `resolveDriverBeta`, `lib/compute/driver-beta.ts`): both legs of every measured beta are `ohlcv_bars` daily bars (the security's and the driver's own), 730 days, only days before today, pairing sessions both series carry. This engine reads no `prices` row for a beta and no `benchmark_prices` row at all. A return pair whose move differs from the driver's by more than 0.35 in log terms is dropped (an unadjusted split, whatever the market did; a real crash day is kept; a split coinciding with an offsetting move can pass, a documented limit). "Measured" needs 60 pairs and a slope t-statistic of at least 2 in size. An r-squared floor was tried first and rejected real links over two years; r-squared is evidence only. Reasons when nothing is measured: `foreign-session` (a non-dollar security), `driver-bars-missing`, `no-daily-bars`, `short-history`, `flat-driver`, `low-fit` (the link cannot be told apart from zero). The older `computeSecurityRegression`, `security_betas`, `resolveProxyBeta` and Defense are unchanged.

**Daily-bar capture** (`lib/tws/daily-bar-capture.ts`, a non-blocking Step 7 of the sync; `scripts/backfill-daily-bars.ts`): two years of daily regular-hours bars for held stocks and ETFs, option underlyings, the three drivers and seeded tracked indexes; 20 names per batch, one batch per 25 minutes, through the existing limiter. It never stores today's bar or a closed-day bar, always refetches the trailing two weeks, replaces the whole window in one transaction on a split-basis change (and then removes the security's older daily bars on the stale basis), and refuses a reply that starts late or holds too few bars. Funds, bond funds, non-dollar securities and rows with no contract id are skipped (`dailyBarCaptureEligibility` is the one rule). The backfill script is a dry run by default on its own read-only connection; `--apply` needs a named database, refuses while the app answers, and takes a backup first. It was applied to the live database on 2026-11-24 with the owner's go-ahead.

**Sides and conservation.** Per case: a position's side comes from its exposure to the driver; a row with no exposure, and a contract that expires before the date, take their side from the sign of their own result. Book = positions that lose + offsetting positions, to the cent, in both cases. Gross value is taken per account before netting. A value that is not known is reported as not known, never as zero percent.

**OPEN.**
- USER: the tracked-index seed (`lib/securities/leveraged-tracked-index.ts`) ships empty, so every leveraged or inverse fund is listed as not modelled. Entries need the owner's word, including whether a sector ETF may stand in for an index with no bars.
- The sync writers stamp a pre-open snapshot (yesterday's close) with today's date; this still affects Defense, Significant Moves and the security regression card. Not fixed here.
- A sector ETF's split has no `corporate_actions` row. The bar-based betas do not depend on it; the repair needs its own rehearsal and go-ahead.
- Mutual funds and a row with no contract id have no daily bars; they show "no prices from the broker" and take the owner's figure.
- An inverse fund whose name the flagging rule misses is floored to +1 in the selloff case (the safe side).
- A mid-session daily bar stored by the Charts page is read by the regression until the next capture overwrites it.
- `computeBenchmarkRegression` and `excludePriceSources` have no caller now; kept with their tests.
- The CLAUDE.md phrase that beta "never" reads chart bars described Defense's `resolveProxyBeta`; it now says so.

**How it was checked.** Every task test-first with a separate reviewer that ran the code on synthetic books and checked the arithmetic by hand (Black-Scholes, conservation, known betas recovered, a split left in on purpose); two plans reviewed by Codex (35 findings folded); a whole-branch review that ran one book through the real route; a read-only run on the live book before and after the backfill; the full suite; a browser pass on a sandbox copy.

## 2026-11-25 — Gains at risk, step 2: try a position before trading it

Step 1 shows what a fall in an index costs the book as it stands. Step 2 lets the owner add a position that does not exist yet and see the book with it, net of its cost, before placing anything. Design: `docs/superpowers/specs/2026-11-24-gains-at-risk-step2-trial-positions-design.md`; plan: `docs/superpowers/plans/2026-11-24-gains-at-risk-step2.md`. Figures here are synthetic.

**What it is.** A "Try a position" form on the Gains at risk page: an option to buy or write, or shares to buy or sell. The page shows, for the selected case, the book as it is against the book with the trial positions: both lines, a table with the difference and the share of gain given back before and after, what the trial positions cost with no move by the date, and where they start to pay for themselves. Nothing is stored and nothing is traded; trial positions live in page state, survive a refresh and a scope switch, and are lost on reload. No recommendation and no ranking. The single-stock driver, a rise in the index and a comparison grid of candidates remain step 3.

**Owner rulings.**
- A "Get quote" button, not typed prices only: typing every price would be slow enough that the tool would not be used.
- Only a security the app already knows can be tried; a new symbol is added to the watchlist first.

**A trial option is fixed at the click.** The entry records the price paid, the underlying price used, the volatility solved from the two, and the app's own valuation price for the underlying at that moment. It is solved once (`solveTrialEntry`, through its own route) and never again: a size-only edit keeps the entry and the original holdings snapshot; only a change of contract terms, side or price makes a new one. A price no volatility explains is refused, never replaced by the broker's volatility.

**A trial is marked relative to the app's own price series.** The live quote's underlying price is right for solving the volatility; the stored price is what the book's own rows of that name are valued from. The two are different bases and are never differenced. The engine values the option at the entry's underlying price scaled by how far the app's valuation price has moved since the click. So a trial shows exactly zero when added, whatever the gap between quote and stored price, and afterwards carries the same relative move as the book's own rows. Between syncs the stored price does not move, so a trial does not show intraday movement. Shares are marked against the typed price, so a trade made earlier in the day shows its move since.

**One price per name, in every scope** (`trialValuationPrice`): the stored price when any account holds the name, as shares or through a held option; else the latest daily closing bar; else the last stored price with its date. The symbol lookup returns the same price, so a share trial at the default price starts at zero. The stress scope never changes a name's price.

**The cost is inside the line, and named truthfully.** A trial's result is what it is worth at the date less what was paid (or received less the cost to close). Cost kinds: premium paid; premium received (an obligation, not a gain); cash used; cash raised. The cost as a share of the year's gain is shown only for premium paid on a bought option. A trial that cannot be valued or modelled (unknown, an option row, non-dollar, expired, no price, a fund the ladder cannot model with no owner's figure) is refused: zero effect, no cost figure, out of the cash total, counted, with a sentence. The others still compute.

**The book's own figures do not move.** Gross book, every share-of-book line and the beta evidence describe the book as it is. Book with trial positions = book as it is + the trial rows, to the cent, per case. With no trial positions the engine's result is byte-identical to step 1's (pinned).

**Honest about what a quote is** (`fetchOptionQuote`, `lib/tws/option-quote.ts`): one contract, multiplier pinned to 100; live or delayed from the ticks that arrived; a one-sided or crossed quote fills nothing; never a model price; never throws. The broker connection cannot report a frozen quote, so the label comes from the Eastern clock and the exchange calendar: outside the session it reads "market closed: the last quote". The calendar gained the early closes the exchange publishes for 2026 and 2027 (13:00 on 2026-11-27, 2026-12-24, 2027-11-26); both the full-closure list and the early-close list end at 2027 and must be extended together from the exchange's calendar. The time shown is when the owner clicked.

**Safety of the new routes.** `POST /api/tws/option-quote`, `POST /api/tws/daily-bars/ensure` and `POST /api/compute/gains-at-risk/trial-entry` are human routes. Each validates its body at run time, then looks the security up on the server (a non-option, dollar row; a broker contract on file for a quote or a bar fetch), then acts; a refusal sends nothing to the broker and writes nothing. The quote route allows 30 a minute. The compute route validates only the shape of trial positions and returns the engine's result untouched.

**One-name daily bars.** The capture's per-security body is one function used by the sync batch, the backfill script and `ensureDailyBarsForSecurity`. The one-name call goes through the same limiter and guards, is refused while a batch runs, and a failing name cools off for ten minutes and is refused for the day after three failures. The batch's behaviour is pinned unchanged.

**Protection is never credited on thin evidence.** A trial option on an underlying with no measured link shows only what time and the volatility change do to it in the measured case, carries a warning, and moves in the selloff case; the owner's own figure for the name applies to the trial too.

**Stale replies.** Every form request carries the draft's revision and contract identity; a late or mismatched reply is dropped, changing the contract clears a fetched quote and the price it filled, and leaving the form drops replies still on the way. A reply for an older set of trial positions is never shown. When holdings of a tried name change in any account, the row is flagged and never removed automatically.

**OPEN.**
- USER: a real quote, the chain selects and the one-name bar fetch can only be confirmed with the broker connected. Checks are listed in the task list.
- Between syncs a trial does not move; the page says a trial moves with the app's own price, which updates with each sync.
- A US-listed option with a multiplier of 100 only; no commission or slippage; one price at the click.
- The market calendar ends at 2027.
- The quote resets the shared market-data type to real time afterwards, as the two older snapshot callers do; a stream subscription opened after a quote may lose its delayed fallback.
- No body-size limit on the routes (loopback-only, human routes).
- Step 3: candidate comparison, the single-stock driver and a rise in the index.

**How it was checked.** Each task test-first, then a separate reviewer that ran the code: the engine against an independent Black-Scholes and for conservation; the capture refactor old against new on seventeen scenarios, row by row; the routes with about fifty malformed bodies and spies on the broker and the database; the page's reducers and sentence helpers on every kind. One Codex round on the plan (eleven findings folded). The full suite, and a browser pass on a sandbox copy with the broker disconnected.

## 2026-11-25 (later) — Gains at risk, step 3: one stock as the driver, and candidate options on one budget

Design `docs/superpowers/specs/2026-11-25-gains-at-risk-step3-candidates-design.md`, plan `docs/superpowers/plans/2026-11-25-gains-at-risk-step3.md`. Owner choices: candidates are compared on a same-budget basis; the whole table is computed in one server call on one book. Everything else below is a controller call, reversible.

- **Single-name driver.** The driver name, its share classes and every option on them move by exactly the move; a leveraged fund moves only when an owner-confirmed seed links it; every other position is held unchanged (its options still lose time value). One case, returned under both case keys. Moves from -80% to +100%. Index drivers stay falls-only: the selloff case has no agreed meaning for a rise. Why: a one-stock jump is the question, and a market link would hide it. Cost if wrong: names that really move with the driver show no change.
- **The split follows each row's direction**, and the zero row has none. The crossing is read by the driver's direction, never by put or call (a call on an inverse fund pays on a fall).
- **The driver list is built on the server** from every account: held non-options, option underlyings, trial underlyings; never cash-equivalent funds, bonds, or a name with no usable price. A driver that moves nothing misleads, so the page says when the scope holds nothing that moves with it.
- **A candidate is a step 2 trial**, bought only, solved once at the quote and tied to the broker's contract id from the chain to Add. Sized in exact scaled integers at the mid: cost plus unspent equals the budget. The book loads once per table; a candidate never changes a book or trial figure. Payoffs at expiry are pinned against hand arithmetic, because a conservation test alone compares the engine with itself.
- **Quotes are taken one at a time under a bounded lock.** The market-data type belongs to the whole broker connection and the sync also sets it; every setter goes through one helper with a counter, a quote whose counter changed is retried once then refused "broker busy", and a pull does not start while a sync runs. The installed broker library sends no cancel for a snapshot, so a pull never abandons one in flight and can run one snapshot past its deadline.
- **A contract's stock price and option price must be read within 30 seconds of each other**; otherwise that contract is refused, never priced against an older stored price.
- **An expiry from the broker is compared by day, never as text**: the library's decoder can leave a time on the end of the date.
- **When both a trial and a held row carry a broker contract id, the id decides the match**, whatever the stored terms say (terms can be stale after a split re-strikes a contract).
- **Page state.** Candidate rows and the driver choice live in unkeyed providers and survive a scope change. Any change of inputs, a refreshed quote, or a new book (a sync) clears the rows' figures until the recompute for exactly those inputs returns. The table and the chart build their request with one function. A contract already in the trial list cannot be added twice.

Verified: full suite on the branch; a sandbox browser pass with the broker disconnected (one-stock mode on the real book, the scope change, privacy, phone width, the Compare options section's disconnected state). NOT verified: a real chain, real quotes and broker pacing (owner's live checklist, `docs/plans/TODO.md` G3a and G4a).

After the owner's first real pull (2026-11-25, same day): the pull worked end to end. Presentation changes followed, with no engine or broker change: a row that expires before the valuation date says so ("counted at the worse of two cases: the move comes before it expires, or after"), since the cautious step 1 rule otherwise makes a near-dated contract look useless; the strike picker shows the 15 strikes each side of the price, with the stored price, its date and a marker in the list; a "per $1,000 spent" column, because whole contracts spend very different shares of one budget; short guidance at the top of the page and in Compare options. The chain reply gained the price's date and source (additive).

Tracked-index seeds (2026-11-25, owner confirmed): three leveraged funds now name the unleveraged fund that tracks the same index, so the engine reads the tracked fund's measured beta times the leveraged fund's factor. A stand-in is allowed only when it tracks the SAME index, checked on the issuer's fund page; a sector fund on a different index is not a stand-in. Cost if wrong: a leveraged position moves at the wrong multiple of the driver.


## 2026-11-26 — Plaid rows dated on the session they describe (shipped; live history repaired the same evening)

Plan v4 in gitignored `docs/private/2026-11-15-plaid-session-dating-plan-v4.md` (four Codex rounds; the last REVISE folded). Owner rulings 2026-11-26 in gitignored `docs/private/plaid-session-dating/rulings-2026-11-26.md`. Branch `plaid-session-dating`.

- **The dating rule.** A Plaid read is stored only when it is taken on a trading day and both the request and the answer fall between 07:30 and 09:30 Eastern. Such a read on run day D describes the close of `previousTradingDay(D)`, and every row it writes (holdings, the account snapshot, the source key `plaid:s:<account>:<security>:<session>`, every price) is dated on that session. Plaid's own as-of date is only counted, never used as a date. Outside the window nothing is stored and the answer names why: `market_closed`, `before_window`, `after_open`, `read_finished_after_open`. `force` skips only `already_synced_today`. One module owns the rule and its settings: `lib/plaid/session-dating.ts`.
- **The window opens at 07:30, not at midnight (planner ruling).** Every measurement came from the 07:30 job. An earlier forced read may come before Vanguard's overnight update, and it would also count as the day's sync, so the scheduled read would never replace it.
- **A re-auth outside the window still clears "Reconnect" (planner ruling).** A forced read skipped before the Plaid call, while the connection waits on a re-auth, makes the holdings call as a connection check only and stores nothing.
- **A Plaid snapshot is never the "live" current value** (E1). The Vanguard current value comes from the daily valuation row; only a same-day TWS snapshot is live (`currentValueLiveSnapshotSql`, `lib/db/live-sources.ts`). Today names each Vanguard account's positions session and valuation date separately, and says when a value is not yet updated for the newest close. A failed valuation recompute after a Plaid write is reported, never swallowed (`valuationsRecomputed: false`).
- **The go-live day leaves volatility, Sharpe and beta** (E2), found from the data on every call (`fetchLiveSourceGoLiveDates`); the index, drawdown and cumulative return keep it. Period attribution drops it from the beta regression only, so its alpha carries that one-off step.
- **Freshness and the trust strip** compare each Vanguard account's newest covered session (a Plaid book or a statement book) with the session the 07:30 read should have stored by now (`expectedPlaidSession`). The strip says when history still uses the old dating, when an account's read is held back for the repair, and when two newest Plaid books are identical (computed from stored rows; no saved read state and no retry).
- **The history repair** (`scripts/repair-plaid-session-dating.ts`, planner in `lib/repair/plaid-session-dating-plan.ts`) handles only a measured list of special cases, kept in gitignored `data/repair-configs/plaid-session-dating.json`, and blocks on anything else. A pre-open book moves to the previous session; a book landing on a statement date is dropped (the statement wins); the go-live duplicate, the one post-open read and two partial books are dropped by ruling; one sold name left on a statement date becomes a zero only with the sale in the ledger. Fund prices move one session later (owner ruling; a statement price on the target wins and must match); old Plaid prices on any other security are deleted where broker prices exist. A statement dated on a closed day describes the previous session's close, so a book moved onto that session sits before it without counting as a reorder.
- **The audit** (`scripts/audit-plaid-session-dating.ts`) runs seven gates on a before and an after copy, independent of the repair's own code. Two rules were set from the rehearsal: the statement check compares only stocks, ETFs and non-cash funds, and lists a sale shown until settlement, a month-end reinvestment Plaid shows later, and a fund whose Plaid quantity differs at every month-end; the trade-date check fails on any trade shown early or more than one book late, or when too few trades land on their trade date.
- **OPEN-7 (planner decision):** the repair's zero rows are live tombstones, so undoing and restoring a Vanguard statement batch from the Plaid era can lose one. After such an undo or restore, run the audit's `--check-repair-closures` and, if a zero is missing, the repair's `--remint-closures`.
- **Planner decisions recorded here before the live apply:** old live tombstones moved with their book are relabelled `:live`; old Plaid prices on non-fund securities are deleted; the retry is dropped; the duplicate go-live book is dropped; the repeat-read check is read-side only. U5 (statement-import zero rows) is deferred by the owner, so the import pipeline is unchanged.
- **Correction:** the 2026-10-26 note that the Plaid sync "stamps the run date on prices" described the old code.

Verified: full suite; type check; production build; a rehearsal on a backup copy (dry run with no blocking case, apply, all seven audit gates passing, every repaired zero in place); same-day correlation with SPY restored on both Vanguard accounts after the repair; a sandbox browser pass on the repaired copy (Today, Accounts, Analysis); the fake-Plaid script's four outcomes plus the after-open and closed-day skips. Live window, 2026-11-26 evening, on the owner's go-ahead ("get all the way to live"): landed and deployed `0ddf0925`; quit the app and stopped two idle SQLite helper processes that held the database open (the apply refuses while anything does); the live dry run matched the rehearsal's plan exactly (no difference, no blocking case); apply with its proof and `integrity_check` ok; all seven gates and the closure check pass against the pre-apply backup; the Today captions, the freshness cell and the trust strip read the repaired state. Left: the first 07:30 read on a trading day and regenerating the stored Analysis narratives.

## 2026-11-27 — IBKR fills dated on the trade date; no live write after the 20:00 rollover (built; live steps owner-gated)

Plan `docs/superpowers/plans/2026-11-27-ibkr-trade-date-and-evening-writes.md` (its Design section is the spec). It rests on the 23x5 audit of the same day and one Codex design review, verdict REVISE with twelve findings, all folded into the plan as R1 to R12 before any code. Branch `claude/ibkr-23x5-audit-9bab1b`. IBKR's rule, from its overnight-trading page (https://www.interactivebrokers.com/en/trading/us-overnight-trading.php): a US-stock fill from 20:00 to midnight Eastern takes the NEXT trading day's date. IBKR's 23x5 schedule starts Sunday 2026-12-06, so this must be deployed before Sun 2026-12-06 18:00 Eastern.

Why: the parser kept the calendar date of the Trades "Date/Time" stamp, while IBKR's statements already file an evening fill by its trade date (a Sunday-evening fill arrived with the next month's statement). A wrong date moves the holding period, the wash-sale window, the exact-date broker reconciliation, statement-month anchors and lot drift, the split end-of-day rule and trade reviews. Separately, the live writers stamped today's date on positions and account values that already include next-trade-date fills and marks after 20:00, and the gap turns into fake cash on today's row.

Rulings (agent rulings, reversible; the owner may overturn any):

- **D1. The rule.** The trade date is the clock date when Eastern time is before 20:00 and the clock date is a trading day; otherwise `nextTradingDay(clockDate)` (`tradeDateOfExecution`, `lib/calendar/trade-date-rollover.ts`; `TRADE_DATE_ROLLOVER_ET = "20:00"`). It applies only when the Trades row's Asset Category is "Stocks", its currency is USD, and the statement's `WhenGenerated` ends in EST or EDT. Every other row keeps its clock date, and one stamped 20:00 or later or on a closed day gets a parser warning naming why (category, currency, zone, or no `WhenGenerated`).
- **D2. Calendar coverage.** The 2024 and 2025 NYSE full closures were added to `NYSE_FULL_CLOSURES` on the Mac and in the Worker mirror (parity-pinned), from ICE/NYSE Group releases only: the 2024-2026 holiday calendar release, plus the separate release for the National Day of Mourning on 2025-01-09, which that table does not list. They were cross-checked against the stored SPY daily bars for the span those bars cover; the early months of 2024 rest on the release alone. Owner to confirm the list. `nyseClosuresCover(from, to)` is true only inside the listed years; a needed roll outside them is refused and warned (parser) or listed (repair). Early closes for 2024-2025 were NOT added: `NYSE_EARLY_CLOSE_YEARS` stays 2026-2027, so a 2024-2025 early-close day reads as a full session.
- **Ruling R-PF1.** A weekday stamp before 20:00 returns its clock date unrolled whatever its year (a fill on a weekday before 20:00 proves the day traded). The coverage refusal applies only when a roll is needed. Otherwise every daytime trade before 2024 or after 2027 would warn for nothing.
- **D3. Identity.** The source key keeps the CLOCK date, so re-importing an older statement still dedupes; only `transactions.trade_date` moves. Every Trades row gains an `IBKR execution time: YYYY-MM-DD HH:MM:SS` note line, with or without an O/C code (`ibkrExecutionTimeNote` / `readIbkrExecutionTime`, `lib/import/ibkr-trade-direction.ts`; the reader falls back to the direction note's time). The line is visible wherever notes show. The direction backfill accepts a stored date equal to either the trade date or the clock date.
- **D4. Scope.** The Trades section only. Corporate Actions keep their stamp date (splits are stamped after the close; rolling one would replay the next day's trades before it). Dividends, interest, fees, deposits and transfers carry plain dates.
- **D5. Replay order.** One key, `ibkrTradeOrderKey(executionTime, tradeDate, opening, hasDirection)` (callers read a row through `ibkrTradeOrderKeyOfNotes`), orders fills within a trade date: buys with no time, fills from earlier calendar days that roll onto this date (by full stamp), fills on the date itself (by stamp), sells with no time. The lot engine (`lib/compute/tax-lots.ts`), trade-review replay (`lib/trade-review/market-context.ts`) and `scripts/repair-ibkr-mixed-trade-splits.ts` all call it; the three old `startsWith(trade_date)` copies are gone. A Friday-evening and a Sunday-evening fill that both roll to Monday replay Friday first. A legacy row whose stored date still equals its evening clock date keeps its broker time.
- **Ruling R-F1 (amends D5, found in the final review).** Phases 1 and 2 (an earlier-day fill booked to the date, a fill stamped on it) need DIRECTION EVIDENCE: an `IBKR trade direction:` note with open or close true. A row without it always replays as an untimed buy (first) or an untimed sell (last), whatever execution time it carries. Reason: every new Trades row, and stored rows after the repair (R-T4a), carry the execution-time line; read as an order it turned a no-code same-day sell-then-buy on a flat book from one matched sale into an unmatched sale plus an open lot. Buys first and sells last is the engine's long-standing safe order when a fill's side is unknown, so history replays as before. Guards: `tests/compute/tax-lots-ibkr-order-no-direction.test.ts`, `tests/import/parsers/ibkr-trade-direction.test.ts`, and the trade-review parity case in `tests/trade-review/market-context-replay-order-fx-premium.test.ts`.
- **D6. Evening writes.** After the rollover on a trading day, nothing is written dated today by the TWS positions sync (holdings, its price rows, the account snapshot), the Step 3 price snapshot, the streaming Save, the Web API holdings writer or the Web API quote prices. Metadata and `security_quotes` still update, as on a closed day. The reason is `after_trade_date_rollover` (`liveWriteSkipReason`, `lib/calendar/live-write-gate.ts`; words in `lib/ui/live-write-skip-message.ts`; the three `market_closed` strings are byte-identical to before). Rows are never dated tomorrow (keeps the 2026-10-09 rule). Cost: if nothing synced between 16:00 and 20:00, that day's TWS close is not captured that evening. Two older tests that pinned a 21:30 Eastern write dated the Eastern day were moved to 19:30, keeping their purpose (never the UTC day).
- **D7. Late writes.** Each writer checks the gate when it starts and again just before its write transaction, through an injected `clock`. A request that starts at 19:59 and writes at 20:01 writes nothing dated. After a late skip, `fetchSnapshotPrices` returns `[]`, the same shape as a skip at the start, so "N prices updated" never counts prices that were not stored. On an empty reply the manual Prices refresh (`app/api/tws/prices/route.ts`, `skippedReason` and `skipMessage`) and the sync's Step 3 log ask `liveWriteSkipReason` and say why in the shared words (final review M3). An explicit past as-of date is never skipped by the rollover.
- **D8. Repair evidence.** `scripts/repair-ibkr-overnight-trade-dates.ts` (planner `lib/repair/ibkr-overnight-trade-dates.ts`) re-dates stored rows only from the original statements, through a manifest `[{ batchId, path }]` checked against each batch's filename. It matches rows by batch and source key, then symbol, quantity and amount; re-dates a row only when its stored date equals the parsed clock date; and lists, never touches, a row it cannot explain under one of five reasons: `no_statement_row`, `date_mismatch`, `out_of_scope`, `calendar_not_covered`, and `unreadable_stamp` (added in review: the statement's stamp cannot be read). The apply re-reads every planned row inside the transaction and refuses the whole apply on any difference; it writes `trade_date` and `notes` only and bumps `tax_input_generation` once, only when a row changed. Database from `--db` or `REPAIR_DB_PATH`, printed first; dry run by default; `--apply` takes a backup first. The dry run also counts stored `ibkr:trade:` rows in batches the manifest does not name (left alone), and `--list` prints the ids behind each count: transaction ids per reason, affected round-trip ids, unnamed batch ids; never a symbol, date or amount (final review M1, M2).
- **Ruling R-T4a.** The repair writes the execution-time line only on a re-dated row and on a row with no usable time. A row whose direction note already carries the time is left alone, since the reader falls back to it; a live repair should touch the fewest rows.
- **D9. Saved reviews.** Saved trade reviews are not rewritten. A re-dated round trip shows the existing pairing-mismatch warning (2026-09-06 rule), and the repair lists the affected round trips (it may over-list a same-day daytime round trip of the same name).

**A published-figure change from D2.** Adding the 2024-2025 closures widens `isMarketClosed` for every caller, not only the trade-date rule. Volatility and Sharpe for any window that crosses a 2024-2025 US holiday move slightly, because a holiday's return now folds into the next session (the 2026-11-15 one-return-per-session rule). This is a correction, but it changes figures already shown. Two pinned outputs were re-captured for that reason only: the daily-bar capture pin (session counts) and the empty-scope risk digest (volatility and Sharpe only).

**`scripts/repair-closed-day-tws-rows.ts` now plans more.** With 2024-2025 in the closure list, its dry run plans deletes on 2024-2025 US holidays too, including a non-US listing's price on a US holiday. Read its plan before any `--apply`.

**Known limits.**

- Rows with no O/C code (Forex today) keep buy-first / sell-last within a date (R-F1), so their execution time does not order them. A Forex row stamped 20:00 or later keeps its clock date and, unlike other out-of-scope rows, adds no per-row parser warning (final review M5).
- A request that starts before 20:00 and reaches its write after Eastern midnight is not caught: the as-of date is fixed at the start and is then a past date.
- Without a `WhenGenerated` line no row rolls, and every evening row warns. Real statements are expected to carry the line; the first December statement confirms it.

**Live steps (owner-gated, not run):** deploy; the history repair (manifest from the original statements, dry run, backup, rehearsal on a copy with a tax-lot recompute, then live); the first Monday evening check of the gate and the close tick; the first December statement. Listed in `docs/plans/TODO.md`.

Verified: full suite, shared verification, production build, and a sandbox browser pass with a synthetic statement (preview, commit, Accounts transactions and Tax Lots show the trade date; batch undone). On that sandbox copy the branch's lot engine and `main`'s produced identical lots, sales and replay warnings, so the new replay key changes nothing for history imported before it. The final-review fixes (R-F1; the repair's `--list` and unnamed-batch count; the Prices refresh skip message; no Forex rollover warning; the holding-period and tax-year engine tests) were verified by the full suite, the type check and the shared verification; no browser pass was run for them. Counts and real-fill evidence go to gitignored `docs/private/` only.

## 2026-12-08 — TWS prices dated by the session they describe; matured-bond statement rows kept (built; repairs run 2026-12-09)

Found while importing the November 2026 statements: the anchor-day holdings/cash split was off by the TWS marks (totals exact), and every redeemed Treasury bill had lost all of its holdings rows. Two separate causes.

**TWS price rows one session behind.**

- **Cause.** IBKR's CLOSE tick is "the last available closing price for the previous day", and until about 20:15 Eastern that is the PREVIOUS session's close. `fetchSnapshotPrices` took CLOSE first outside 09:30-16:00 and stamped it with today's date, on the assumption (2026-08-06 after-hours fix) that it was today's close. Runs after about 20:15 used to overwrite the row with the right close; the 20:00 live-write gate (2026-11-27 D6) removed those runs, so from then on nearly every day's row showed the day before's close. Checked against the stored daily bars for every TWS row since August: on days whose last run ended before 20:00, the stored figure equalled the previous session's bar close or sat within a few hundredths of a percent of it (a feed-rounding difference), and essentially never matched the day's own close. The exceptions were runs from before the 08-06 fix. This also corrects the D6 note that a day with no 16:00-20:00 sync misses its close that evening: those runs never stored the day's close.
- **Rule (`datedSnapshotPrices`, `lib/tws/snapshot.ts`), US-dollar listings (stocks, ETFs, bonds, every option):** LAST, else DELAYED_LAST, is today's price and is stored only inside today's regular session (09:30 to the day's close, early closes included: `inRegularSessionET`, `lib/calendar/market-session.ts`). CLOSE, else DELAYED_CLOSE, read before the 20:00 rollover, is stored under `previousTradingDay(today)`, at any time of day; it also replaces the previous day's last intraday mark with the official close. A close read at or after 20:00 (reachable only with an explicit past as-of date) is today's. Outside the session no LAST is stored (keeps the 08-06 after-hours protection). The result carries `priceDate`; the synthetic-close bump receives the dates actually written.
- **Checked under 23x5 (2026-12-08, the first weekday after IBKR's 23x5 schedule began).** The evidence behind the rule predates 2026-12-06, so a read-only script on its own TWS client id (no writes, market data type as the app sets it) read the CLOSE tick for ten US stocks and ETFs at 16:08 and again at 19:45 Eastern. At both times every one equalled the PREVIOUS session's official daily-bar close to the cent and differed from that day's close: under 23x5 the tick still rolls after 20:00, not at 16:00. The after-hours LAST also differed from the day's close on most names, which supports never storing it. Raw output in gitignored `docs/private/` (public market prices only).
- **Foreign listings keep the old rule** (`tickPriorityFor`, stamped today): their exchanges close on their own clocks, and a KRX close read after the US close does describe the Eastern day it is stamped with.
- **The positions sync** (`lib/tws/positions.ts`) stores the broker's portfolio mark under today only inside the regular session (US-dollar listings). Outside it the mark is a stale or extended-hours figure. Holdings and the account snapshot are unchanged.
- **Not changed then:** the streaming Save and the IBKR Web API writers. Changed 2026-12-09; see that entry.
- **Repair (run 2026-12-09, owner's OK after a rehearsal on a copy):** `scripts/repair-tws-price-session-lag.ts` (logic `lib/repair/tws-price-session-lag.ts`) replaces a stored TWS row with its own day's bar close only where the row equals the previous session's bar close within a tenth of a cent (stored floats such as 359.48999 for 359.49) and differs from its own day's close, for a US-dollar security dated before today with no split after the row's date; then it recomputes daily valuations. A half-cent value (a bid/ask midpoint) or an intraday mark is not the stale-close signature and stays; so do rows with no bars (options, bonds, funds). 2,847 rows changed; every snapshot-anchor total was unchanged and the inferred cash moved toward the broker-reported cash. Counts in gitignored `docs/private/`.

**Matured-bond purge deleted statement history.**

- **Cause.** `purgeMaturedBondHoldings` deleted every holdings row of a matured bond, statement rows included, and it runs after every import and every sync. The months a bill was really held lost it from holdings; its value fell into inferred cash. Same class as the option purge fixed 2026-11-04.
- **Rule.** Both branches now carry `NOT statementSourcedHoldingSql(COALESCE(source_key, ''))`; a live-sync row for a matured bond is still purged. With the rows kept, two readers had to learn the maturity themselves:
  - **`latestHoldingsPredicate`** (`lib/queries/latest-holdings.ts`) leaves out a security past its maturity date (`unmaturedSecuritySql`), measured against the as-of date when one is given, else the Eastern today, and held through the maturity day itself. Until the next statement closes the pair, the kept statement row would otherwise stay the "latest" row in every current-holdings reader (about forty of them carried no maturity check of their own, because the purge had hidden the gap). Because the predicate now reads the Eastern today, it must be built per query: the two module-level copies (`CURRENT_BOOK_SQL` in `lib/digest/anomalies.ts`, `LATEST_HOLDINGS_CTE` in `lib/queries/analysis.ts`) became functions (`currentBookSql()`, `latestHoldingsCte()`), and `tests/repo/latest-holdings-built-per-call.test.ts` fails on a new module-level call (a frozen day at server start would go stale in the long-running app). A scenario no longer lists a matured bond as "matured, not priced"; it is not a position. Nine tests with hand-built `securities` tables gained the real `maturity_date` column.
  - **The daily valuation's statement-bond carry onto Plaid days** (`lib/compute/daily-valuation.ts`) stops on the maturity day: from then on the redemption cash is in the account, and carrying the bond too would count it twice. It used to ride on until its price went stale.
- **Restoration (run 2026-12-09, same rehearsal):** `scripts/repair-matured-bond-statement-rows.ts` (logic `lib/repair/matured-bond-statement-rows.ts`) puts a lost row back under its ORIGINAL source key and import batch, so an undo of that batch removes it exactly as before. Sources are statement evidence only: archived canonical holdings CSVs re-parsed by today's parser (the batch's filename must equal the file's), and for a month with no archived CSV a pre-purge backup's statement rows (same batch file in both databases). It never overwrites another statement row and refuses when two sources disagree. 4 rows restored; the 7 other matured bills predate the first statement snapshot (2026-03-27) and never had statement rows.

Guards: `tests/tws/snapshot.test.ts` ("session dating"), `tests/tws/positions-hardening.test.ts`, `tests/tws/closed-market-day-writers.test.ts`, `tests/mutations/matured-bonds.test.ts`, `tests/queries/latest-holdings.test.ts` ("matured bonds"), `tests/compute/daily-valuation-cash-split.test.ts` ("stops carrying a statement bond from its maturity day on"). The changed TWS and bond tests were also run with the clock faked to before the open, after the close, after 20:00 and a Saturday, so none depend on when the suite runs.

## 2026-12-09 — The streaming Save and the IBKR Web API writers date prices by session

The three writers left over from 2026-12-08 now follow the same rule. Landed as `1bf62661` and deployed 2026-12-10.

- **Streaming Save** (`saveStreamingSnapshot`, `lib/tws/streaming.ts`) goes through the snapshot's own rule (`datedSnapshotPrices`): the cached last price is today's only inside today's regular session; the cached close (the CLOSE tick, the previous session's until about 20:15 Eastern) goes under `previousTradingDay(today)`. The bid is no longer a fallback: it is a quote, not a trade. A foreign listing keeps the snapshot's old rule. `pricesSaved` counts rows, so one security can give two (its close and today's price). Each cached quote carries `usdListing` (absent means US dollars, the stream's default).
- **IBKR Web API quote writer** (`fetchAndStoreQuotes`, `lib/ibkr/refresh.ts`): the parser now keeps the marker IBKR puts on field 31 (`lastMarker`, `lib/ibkr/market-data.ts`), where "C" means the prior close (the contract has not traded this session) and "H" means halted. `datedWebApiLastPrice` (`lib/ibkr/quote-dating.ts`) is the one rule. A trade is today's price only inside the session. A "C" value goes under the previous trading day before the open and during the session, which also stops an untraded option's or bond's prior close from being stamped today mid-session. Not stored: a "C" value after the close (its roll time was never checked against bars for the Web API, unlike the TWS CLOSE tick, so a skipped row beats a possibly misdated one), an "H" value, and any pre-market or after-hours trade. A foreign listing keeps today's stamp.
- **IBKR Web API holdings writer** (`writeIbkrHoldings`): the position mark is stored under today only inside the session for a US-dollar listing (`webApiMarkIsToday`), the TWS positions rule of 2026-12-08. Holdings and the account snapshot are unchanged.
- **Exposure in practice:** the Web API timer runs only 09:30-16:00 Eastern on trading days (`lib/tws/webapi-refresh-gate.ts`), so its main error was the mid-session "C" stamp. Out-of-hours runs come from the manual fallback route and `scripts/ibkr-refresh-holdings.ts`. The streaming Save is a manual button that could be pressed at any hour.
- **Tests:** `tests/ibkr/quote-dating.test.ts`, `tests/tws/streaming-session-dating.test.ts`. Older writer tests that ran on the wall clock now pin a mid-session clock (their subject is not dating), and the 19:30 streaming test now expects the close under the previous session.
- **Stored history:** the 2026-12-09 repair already covered TWS-source rows whose value is the previous session's bar close, which includes rows these writers stored the same way. A mid-session "C" row for an option or bond has no bars and was left alone by that repair; it is a previous close carried one day, not a wrong figure for its own date.

## 2026-12-11 — Analysis Diagnostics review: classification gaps, factor summary strip, layout

Owner complaint: too much reads "uncategorized" and the AI factor is not visible. Three phases, all landed together (plans `docs/superpowers/plans/2026-12-11-diagnostics-phase-a.md` and `2026-12-11-diagnostics-phase-bc.md`, each with its Codex review record). Rulings are owner-delegated and reversible.

- **Not applicable is a display bucket (Phase A, R2/R5):** a bond, bond fund or cash fund (an option through its underlying) reads `Not applicable` for market-cap size, style and the five company-business factors (growth vs value, AI, tariff, onshoring, crypto). One predicate, `isFixedIncomeOrCash` with its SQL twin (`lib/compute/fixed-income-or-cash.ts`). Stored levels never change, and nothing that computes (macro tilts, scenarios, narratives) reads the label. Rate sensitivity, international, cyclicality and regulatory keep their stored level.
- **One own-sector rule for the Analysis sector split (R4):** `analysisOwnSector` / `explodeHoldingForAnalysisSector` (`lib/queries/analysis.ts`), SQL twin `SECTOR_OWN_BUCKET_SQL`: a cash-equivalent fund is "Cash-equivalent funds" (its look-through weights are not read), a bond is its stored sector else "Fixed Income", anything else `sector ?? fund_category`. Breakdown, sector drill-down and the Sector tilt read it; Cash deploy, scenarios and hedging keep their own identity rules.
- **Tilts read the Breakdown's bucket expression (R3):** options take their underlying's size and style; the 30% guard counts real values and Not applicable only.
- **The full sync classifies new securities (Step 2.55):** static pass, then AI for held securities still unresolved, at most once per security per Eastern day (`settings` row `security_classify_ai_attempts`). The AI write never overwrites a classification saved while it ran, an all-empty answer is not stamped, and only Treasuries take the static "US Treasury" stamp.
- **Factor summary strip (Phase B):** per factor, net delta-adjusted exposure in the factor's top tier (`FACTOR_TOP_TIER_LEVELS`: High, Very High, International, Yes) as % of net worth, split into long and offset. Same rows, base and exposure as the Factor Exposure Breakdown (`getFactorExposureSummary`, parity-tested per factor and level; its holdings SQL is a twin of the Breakdown's, change both). Growth vs Value is not on the strip. Not rated is measured on GROSS exposure (non-cancelling). Estimated-volatility options, unpriced-underlying options and unmodelled leveraged funds are counted, never silently zero.
- **Heatmap direction is opt-in** (`getFactorHeatmap(..., { withDirection: true })`, only the Diagnostics page asks): a row with negative summed exposure shows an "offset" chip; weights, levels, order and `computeMacroFactorTilts` are unchanged (pinned).
- **Layout (Phase C):** Classification opens on Sector, Factor Exposure on AI Exposure; an explicit `?dimension=` is honoured. Significant Moves and Momentum pulse sit under "Market read-outs" below the owner's own allocation.
- **Not changed, deliberately:** the macro-theme card, the security page's factor share and the narratives still weigh by market value (a put counts as positive exposure there). Aligning them moves a published ranking; TODO item D1.

## 2026-12-11 (later) — Factor top-tier view

Owner request: for AI exposure, the counted levels are High and Very High, and the net and gross figures should jump out. Plan: `docs/superpowers/plans/2026-12-11-factor-top-tier-view.md` (Codex review: REVISE, 13 findings, all folded or answered in its record). Code: `getFactorExposureSummary` (`lib/queries/analysis.ts`), `lib/analysis/factor-summary-types.ts`, `lib/analysis/factor-tile-view.ts`, `app/dashboard/components/analysis/FactorTopTierPanel.tsx`, `FactorSummaryStrip.tsx`, `AnalysisView.tsx`.

Rulings (all owner-delegated and reversible):
- **T-R1 Top tier only:** tile and factor page count `isFactorTopTier` rows only. Growth vs Value has no top tier and keeps its old page.
- **T-R2 Net by name inside the tier:** `exposureNameKey` / `nameNettedExposure`; Long = sum of positive names, Hedges = sum of negative names, Gross = Long minus Hedges. Net is unchanged.
- **T-R3 A row's tier is its own bucket** (`factorBucketSql`, Breakdown parity): an option rated differently from its underlying is not netted into the stock's line.
- **T-R4 Two groups:** "Single securities" and "Funds (ETFs and mutual funds)", by the name's own type (an option by its underlying's).
- **T-R5 Funds count in full under their own rating, and the page says so** (`FUND_IN_FULL_CAPTION`).
- **T-R6 Words:** Net, Gross, Long, "Hedges & shorts"; `HEDGE_DEFINITION`; `tierCaption(levels)` names the levels present.
- **T-R7 Layout by capability:** every strip factor gets the panel, no donut, no whole-book badge; the old table sits in a closed details element. A failed summary shows a load-failure state, never the old view.
- **T-R8 Legs and identity:** a name with two or more securities, or any option leg, shows its legs; an option-only name shows its contract.
- **T-R9 Estimates marked on the leg:** "est." with a hover reason (assumed volatility, or no underlying price).
- **T-R10 Unmeasurable positions are counted, never shown as an empty tier** (`topUnmodelledCount`, state `unmeasured`).
- **T-R11 Exact zero only is hidden and counted:** every other name is listed, so the lists add up to the headline figures.
- **T-R12 Order:** by net share, ties by symbol; single securities first.
- **T-R13 Base and its words:** shares are of net worth; when it is unusable, no share prints and `BASE_UNUSABLE_TEXT` says why. Not rated is stated on gross exposure.
- **T-R14 Empty tier:** "No positions {tier} in this scope."

Change to existing figures: the tile's long and offset were per row; they are now per name. Both shrink by the same amount; net is identical.

Execution rulings:
- A cash-equivalent fund is never a top-tier name and is not counted as "nets to zero" (it carries no exposure by rule).
- A base-unusable panel builds no lists (names without a sign under "Long" would mislead).
- The unmeasured sentence has one copy, with the count through `<Count>`.
- A top-tier page drops the donut's badge mentions inside the details.
- Tile Net and Gross wrap instead of touching in narrow tiles (found in the browser check at phone width and with the chat rail open).
  That one-line layout fix was checked in the browser at both widths, not by its own code re-review; the whole-branch review covered the diff.
- When every top-tier name in a scope nets to zero, the panel says so and shows the count (`NET_ZERO_SUFFIX`), never "No positions" (final review).
- The Breakdown caption on a top-tier page has its own copy without the badge clause (`PERCENT_BASIS.breakdownCaptionTopTier`).

Deferred, in TODO D6 to D12: fund look-through, options rated apart from their underlying, "offset" wording, touch access to the estimate reason, a duplicated per-name sum, the Not rated line's different gross, Crypto's legacy "Yes" level.
