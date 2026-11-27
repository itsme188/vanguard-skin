> Archived from CLAUDE.md on 2026-08-10. All facts preserved; read when working in this area.

# Data Integrity

## 0. First principles

When working with financial data (prices, valuations, dates, events), **NEVER** use hardcoded or
guessed values. Always use authoritative data sources (APIs like FRED, Hebcal, IBKR) instead of
generating dates, prices, or financial figures from training data.

When data appears missing or wrong, **investigate the root cause** (check the API response, query
the DB directly) before building UI workarounds. The import engine now derives prices from holdings
`market_value` — every holding with a market value produces a price automatically on import.

---

## 1. Number rendering on user surfaces — single source of truth

- `lib/format.ts::formatLargeUSD`:
  - ≥ $1B → `$N.NNB`
  - ≥ $1M → `$N.NM`
  - ≥ $1k → comma-grouped
  - sub-$1k → 2dp EPS-scale
- `lib/format.ts::parseLargeUSD` accepts `$4.34B` / `4340M` / raw / commas.

Anywhere a Finnhub-shaped string `"EPS X.XX · Rev N"` reaches the user, it goes through
`lib/format/finnhub-figure.ts::formatFinnhubFigure[Compact]` first — **never render the raw
string**.

Applies to: EarningsHub rows, TodayReleases est line, EnrichmentRowSummary, EnrichmentDetail, email
scoreboard, BogeysEditModal display.

Pure formatters at the file level (`formatUSD` / `formatPercent`) are still OK for LLM prompts, CSV
exports, and aria-labels.

---

## 2. Risk-free rate — single source of truth

`lib/queries/risk-free-rate.ts::getRiskFreeRate(db)` reads the cached FRED **DGS3MO** 3-month T-bill
rate from `settings` (key `risk_free_rate`). It falls back to **0.045** if never fetched OR if the
settings table doesn't exist (in-memory test DBs).

Used by:

- `lib/compute/risk.ts` (Sharpe ratio)
- `lib/compute/options-greeks.ts` (Black-Scholes drift)

It replaces the prior 0.045 hardcodes. `scripts/refresh-risk-free-rate.ts` is the manual refresh
path; cache TTL is **48h** via `isRiskFreeRateStale()`.

**Never hardcode 0.045 in new code — always go through `getRiskFreeRate(db)`.**

---

## 3. Empty-state shell — `<EmptySection>` instead of silent `return null`

`app/dashboard/components/EmptySection.tsx` is the single primitive for sections whose data
prerequisite is absent. It renders a titled card with a `reason` (one sentence) plus an optional
`hint` (italic explanation in a tooltip and below-text).

It replaces the silent-null pattern in OptionsGreeksCard / OptionsStrategies / ExpirationCalendar /
FixedIncomeCard.

The same rule holds inside a card (2026-10-08): the Fixed Income card lists a bond it cannot model
with the words "not modelled" and the missing input, never a dash and never a guessed duration
(`lib/compute/fixed-income-exposure.ts`; see `conventions-detail.md`, scenario rate leg).

New Analysis sections that may have no data (no held bonds, no options, etc.) should render
`<EmptySection>`, not `return null` — the page should look intentional, not partially-broken.

---

## 4. Per-scope benchmark default + picker pattern

`app/dashboard/components/FactorAnalysis.tsx` exports `DEFAULT_BENCHMARK_BY_SCOPE`:

| Scope | Benchmark |
|---|---|
| Vanguard | VTI |
| IBKR | QQQ |
| Roth | SPY |
| ALL | SPY |

The Factor Analysis card auto-applies the scope default but lets the user override via a `<select>`
next to the section title.

The same pattern can extend to other scope-aware comparisons (Performance vs. index, e.g.) — keep
the per-scope defaults in one place and reuse the dropdown idiom.

---

## 5. Dual-class symbol resolution — always via `issuerSiblings()`

- `lib/queries/briefing-symbols.ts::getSymbolStatus` walks the issuer family so GOOGL events classify
  as HELD when the user owns GOOG.
- `getSecurityIdForSymbolWithSiblings` does the same for `security_id` lookup.
- `getEarningsForWeekDeduped` post-resolves null `security_id` via family so `<SymbolLink>` fires
  across class A/B variants.

**Pattern:** never compare symbol-string-equal when the surface is user-visible — run
`issuerSiblings(symbol).map(s => s.toUpperCase())` first, then check membership.

---

## 6. Earnings recap requires `actual_value IS NOT NULL`

Commit `921d552`, 2026-05-05.

Enforced in two places:

1. The SQL gate in `findEmailCandidates` (`lib/calendar/enrichment-runner.ts`).
2. A defensive guard in `sendEarningsEmail` (returns **409**).

`enriched_at` alone is **not** sufficient: it only signals that the runner attempted enrichment, not
that actuals were captured. Pre-fix, recaps fired the moment enrichment touched the row and the AI
filled actuals via `web_search` or — worse — drifted back to consensus.

Better no email than a wrong one. The user can re-fire once enrichment lands, or via
`POST /api/earnings/actuals` manual override.

---

## 7. `renderHeadlineTable` consensus precedence

Both columns read `consensus_value ?? consensus_estimate`, never split.

`consensus_value` wins because it's set by the enrichment runner at release time;
`consensus_estimate` is the older Finnhub-sync-time snapshot.

Pre-fix, the cons column read `consensus_estimate` while the actual fallback read `consensus_value`
— when those diverged, the user's printable Δ column was wrong (`921d552`).

---

## 8. `getCrossAccountPositions` cost-basis fallback

TWS auto-refresh writes intra-day positions with `cost_basis = NULL`. Statement imports write the
same `(account, security)` pair with `cost_basis` populated on the period-end date.

The query keys off `MAX(as_of_date)` per `(account, security)` for quantity + `as_of_date`, but
**must `COALESCE(h.cost_basis, latest non-null statement row)`**.

Pre-fix, the most recent TWS row's NULL `cost_basis` silently masked the statement value, the AI saw
"cost basis ?" and hallucinated "around your cost basis" for PRIM (user up 115%) (`921d552`).

---

## 9. Earnings composer model self-talk discipline

`callClaude` passes a strict `system` prompt ("first character must be `#`, no preamble, no
narration, no closing commentary") and post-processes through `stripModelPreamble`, which trims any
leading lines that aren't markdown structure markers (`#`, `|`, `-`, `*`, `>`, `---`, code fence).

Sonnet 4.6 occasionally leaks "Good, now I have enough to construct the brief. Let me synthesize…"
without these guards. The system prompt is the primary defense; `stripModelPreamble` is the
failsafe.

Don't write helper output that needs to start with anything other than a markdown structure marker —
the stripper will eat it (`921d552`).

---

## 10. `isPlausibleEarnings` — applied at `renderHeadlineTable` AND `EarningsHub.tsx`

Same `>1.7×` / `<0.5×` EPS sanity guard that read-throughs use.

- **Email scoreboard:** actual cells blank out and a
  `⚠ Reported actuals were flagged as implausible` italic sub-line surfaces beneath the table.
- **Today-view EarningsHub:** `actualsAreImplausible(consensus, actual)` helper wraps
  `parseFinnhubFigure` + `isPlausibleEarnings`. Flagged rows render `—` in the Cons EPS / Act EPS /
  Cons Rev / Act Rev cells with a `⚠` glyph in the delta cell (desktop), or an italic warning
  replacing the Act line (mobile).

Add a guard on any new surface that displays a Finnhub-shape `actual_value` string — the helper
lives in `app/dashboard/today/EarningsHub.tsx` and is exported for reuse.

---

## 11. Finnhub queried-symbol canonical

`fetchFinnhubEarningsForSymbols` uses the symbol the app **queried** as the canonical identifier —
never trust `entry.symbol` from the response, which can come back with a foreign-exchange suffix
(e.g. asking for "GFL" returns "GFL.TO", the Toronto listing).

The raw Finnhub-returned symbol stays in `raw_json.finnhub_symbol` for debugging.

Pre-fix, GFL.TO events never surfaced as held in EarningsHub because `getSymbolStatus` matched on the
user's "GFL" while we'd stored "GFL.TO" (`921d552`).

---

## 12. Earnings bogeys — `earnings_bogeys` is the single home for user-curated consensus + whisper

**Migration 043.**

### 12.1 Upload inlet (PDF or screenshot)

Multi-symbol PDF **or screenshot** upload (2026-07-26, `c6e6598`): PNG / JPEG / WebP / GIF via the
Claude `image` block — iPhone screenshots are PNG; HEIC photos are rejected with guidance;
`resolveBogeysUploadMediaType` maps MIME-first, with extension fallback only on empty/octet-stream.

Flow: `lib/earnings/extract-bogeys.ts::extractBogeysFromUpload` (`extractBogeysFromPdf` is the
back-compat wrapper; Sonnet + native document/image block + `parseLargeUSD` defensive coercion) →
fan-out via `issuerSiblings()` to matching `calendar_events` rows in `[weekOf-3d, weekOf+10d]`.

### 12.2 Composer integration

`send-earnings-email.ts::renderBogeysBlock` slots after the user-notes block; the recap prompt
explicitly anchors beat/miss on whisper when present.

Since 2026-10-08 a row counts for a composer only when that composer prints something from it:
the block renders from `bogeysPrintedInPrompt` (`lib/earnings/bogey-prompt-entries.ts`), so an
entry with nothing under it is never listed, and the vendor EPS consensus is printed and labelled
as the vendor's. The cloud email applies the same rule (`workers/cron/src/bogey-content.ts`). The
edit modal's read, `getBogeysForEvent`, stays unfiltered. Detail:
`docs/reference/earnings-pipeline.md` §14.

### 12.3 Per-event UI

`BogeysEditModal` has three sections:

1. Existing list + delete.
2. **Actuals override** — writes back to `calendar_events.actual_value` in Finnhub-shape via
   `POST /api/earnings/actuals`.
3. Manual entry.

UNIQUE on `(event_id, source, source_label)` so re-uploads update in place.

### 12.4 Newsletter auto-extraction (#11, 2026-07-16)

`lib/earnings/extract-newsletter-bogeys.ts::extractBogeysFromNewArticles` runs after
`extractLevelsFromNewArticles` in **BOTH** research-sync routes (best-effort, never fails the sync).

- Scanned-marker column `research_articles.bogeys_scanned_at` (**migration 066**) — mark on success
  AND on no-mention, never on transient failure.
- Symbol pre-filter gated on the `AMBIGUOUS_TICKER_WORDS` stoplist: common-English-word tickers like
  IT / ALL / NOW / MET / LOW need a `$cashtag` or a finance cue; normal tickers including 3-char
  TSM / AMD / GS match plain prose. **NEVER re-gate on length** — the length gate silently killed
  major holdings.
- `extractJsonArray` + `parseLargeUSD` parsing.
- Rows land with `source='newsletter'`, `source_label=<source name>`, and `ai_extraction_model` from
  `resolveFeatureModel`.
- Feature key `newsletterBogeyExtraction` → `$workhorse`.

### 12.5 Sunday-briefing reminder

`lib/earnings/bogeys-reminder.ts::renderBogeysReminderLine` appends one sentence at **SEND** time
(coverage-guard discipline) when ≥3 held/watchlist reporters in `[weekOf, weekOf+4d]` have zero
bogeys.

### 12.6 Expected move (feedback #5, migration 073, 2026-08-03)

`earnings_bogeys.expected_move_pct` — absolute percent (±6% → 6) — captured by all three inlets:
PDF/screenshot + newsletter extraction prompts, and the manual modal.

Parsed everywhere through `lib/format.ts::coercePercent` (single source; tolerates `"±6.0%"` /
`"+/-6%"`). **Never `parseLargeUSD` for percents.**

**Sheet > straddle > iv_approx precedence** lives in
`lib/earnings/expected-move.ts::resolveExpectedMove` (zero-import; byte-parity Worker mirror
`workers/cron/src/expected-move.ts`, parity-pinned), applied at exactly three choke points:

1. Composer `loadIntelView`
2. Cockpit `decorateCockpitIntel`
3. Worker `resolveIntelCtx`

**Never inline a second precedence.**

Sheet-resolved renders source-labeled (`±6.0% (TMT Breakout 7/28 weekly)`) with no staleness suffix —
a curated bogey doesn't decay like options pricing. Snapshot bogey rows carry the column; pre-8/03
snapshots degrade to market-derived.

---

## 13. Earnings intelligence cache (migration 065)

`earnings_intel` holds per-event implied move: straddle via headless IBKR chain
(`lib/ibkr/option-chain.ts`, with params/field-codes pinned by
`scripts/probe-ibkr-option-chain.ts` — **NEVER edited from docs alone**), with an `iv_approx`
fallback.

### 13.1 Chain cache warm-up (2026-07-20 live probe)

`/iserver/secdef/strikes` returns the empty cold-cache shape **INDEFINITELY** (9+ polls, multiple
months, RTH included) unless a `/iserver/secdef/search?symbol=X&secType=STK` call runs first.

`resolveAtmContracts` issues a best-effort warm-up search before the month scan (failure non-fatal,
retry loop kept as defense) and `ResolveArgs` carries `symbol` for it.

**Never remove the warm-up:** without it, every intel row silently degrades to `iv_approx` — the
entire Apr–Jul season did. The 7/8 probe's "polling warms it" note held only because that session's
own search calls had primed the cache.

### 13.2 `earnings_report_history`

Per-symbol AV surprise history + Yahoo next-day moves. 70d staleness, ≤12 quarters, family-aware
reads.

### 13.3 Orchestration

Single orchestrator `lib/earnings/intel.ts::ensureIntelForEvents` — 30-min in-process TTL, AV cap
5/run, never throws (intel can never block a send).

Consumers:

- Preview composer (`forceFresh` at T-2h)
- Recap echo (read-only)
- Cockpit route (`decorateCockpitIntel` — `buildCockpitPayload` itself stays network-free)
- Snapshot v9 → Worker read-only rows with "as of"

All figures are public market data — plain formatters, never privacy-masked.

Spec: `docs/superpowers/specs/2026-07-08-earnings-intelligence-design.md`.

---

## 13b. Transcripts are keyed by FISCAL quarter, and a call must say which quarter it is (2026-10-07)

Supersedes the parts of §14 below that describe a calendar-derived request and "at most one vendor call per day per name".

- **The vendor's quarter parameter is fiscal.** A print's fiscal quarter and year come from the Finnhub entry stored on an earnings event (`calendar_events.raw_json`, `$.entry.quarter` / `$.entry.year`), often on a superseded twin beside the live row: `expectedFiscalQuarterForPrint` (`lib/transcripts/fetch.ts`). Requesting a calendar quarter for a company with an offset fiscal year returns an OLDER call, which the app used to treat as the print's.
- **A call has no date; its only evidence is its own words.** `statedFiscalQuarterFromTranscript` (`lib/mutations/transcripts.ts`) reads the quarter the opening states. On the same-day path a vendor call is cached only when it states the print's fiscal quarter (and year, when it states one); a call that states nothing is rejected. Every other writer is guarded at the single insert, `upsertTranscript`: a call is never stored under a key its text contradicts.
- **A filing has a real date.** An 8-K whose filing date is within `PRINT_FILING_WINDOW_DAYS` of the print is stored for that print under the print's key even when the release's own label differs. A call can never use this exemption (the insert checks the source).
- **No Finnhub entry means no vendor request**; the filing path runs. Vendor requests for one print are bounded to one per 12-hour slot while nothing is cached.
- **"The latest" has one default, and it says when it is not sure (2026-10-08).** `fetchLatestTranscript` (`lib/transcripts/fetch.ts`) serves the fetch button, `POST /api/transcripts` with no quarter, and the chat tool. Three cases. (1) The most recent print's fiscal quarter is known: the request is made by that fiscal quarter and tied to the print's date. (2) The print is on file but no Finnhub entry states its fiscal quarter: only the print's 8-K is fetched, matched by filing date, and a cached call dated inside the print's window is found after the filing path; no vendor is asked by calendar quarter, because for an offset fiscal year that returns an OLDER call, which used to come back as "the latest". (3) No print is on file: the calendar default is all there is, and the result carries `latestConfirmed: false`. "The most recent print" means the newest one whose RESULTS are on file. When a newer showing print is on file with no results yet (the day of a print), the document fetched is still the earlier print's, and the result says so: `latestConfirmed: false` with a `latestNote` naming both dates. Which document is fetched does not change; only the label does. Tests: `tests/transcripts/fetch.test.ts`, `tests/api/transcripts-route.test.ts`, `tests/dashboard/transcripts-refresh-latest-note.test.ts`.
- **Nothing is deleted.** Rows keyed the old way are correct transcripts of the quarter they state. `scripts/audit-transcript-keys.ts` and `scripts/audit-transcripts-quarter-mismatch.ts` are read-only reports (the old delete flag is refused).
- **Guidance and Risk sections** are sliced from paragraphs before the Q&A, skip the welcome, safe-harbor sentences and filing cover text, exclude analyst and operator turns, and start at the matching sentence. `scripts/repair-transcript-sections.ts` (dry-run by default; skips sources that supply their own sections and empty text) rewrites stored sections; expect nearly every stored call to change.

## 14. Same-day transcripts (#12, 2026-07-16)

`lib/transcripts/same-day.ts::fetchSameDayTranscripts` runs as the **LAST** best-effort step of
`runEarningsEmailSweep` (never throws, never blocks).

### 14.1 Candidate selection and pacing

Candidates = held/watchlist earnings events with actuals, released ≤36h ago (negative age excluded —
a pre-print manual actual never fetches), family-deduped, with no cached transcript for
`(ticker, year, quarter)`.

Pacing via `calendar_events.transcript_attempted_at` (**migration 067**) — stamped BEFORE the fetch,
≥30 min between attempts, `datetime()` on both sides. ≤2 fetch attempts per tick (Alpha Vantage free
tier).

### 14.2 Cached-EDGAR rows are UPGRADE candidates, not terminal (thin-8-K fix, 2026-07-19)

An `edgar_8k` cache row is a press-release excerpt — a thin one is just the 8-K cover page. It keeps
the event a candidate on a **slower clock**: a 10-day deadline from release, 24h pacing (AV posts
transcripts DAYS after the call; ≤1 AV call/day/name), flowing into `fetchTranscript`, whose
built-in cache-hit AV upgrade does the work.

Fresh candidates spend the shared per-tick budget first, and a FAILED upgrade (fromCache echo) counts
as attempted-not-fetched and never re-runs the AI desk note.

**Never re-add an orchestrator-level `if (cached) continue`** — that exact check dead-coded the
upgrade path and permanently poisoned NFLX Q2 on a 4,091-char cover page. Repair path:
`scripts/upgrade-edgar-transcript.ts <TICKER> <YEAR> <Q>`.

### 14.3 Digest-side dedupe and heading demotion

`composeCallTranscriptsBlock` dedupes same-`(ticker, year, quarter)` rows to the best source (EDGAR
plus its AV upgrade can land in one 24h window), and `demoteEmbeddedHeadings` demotes desk-note
H1/H2s at **RENDER** time (leading title dropped, section heads → `**bold**`) — before truncation,
so the bold-marker balancing sees the final set.

Fetch goes through the existing `lib/transcripts/fetch.ts` chain — the orchestrator's only write is
the stamp.

### 14.4 AI summary

Transcripts with text get a desk-note rewrite via feature key `transcriptSummary` (`$workhorse`, 50k
char cap, preamble-stripped at store time — same marker set as `stripModelPreamble`).

**Since 2026-07-23 the output is VALIDATED before the upsert:**

- `isValidDeskNote` requires a mandated `**Guidance**` / `**Tone**` / `**Surprises**` /
  `**Key quotes**` label.
- `looksLikeDeskNoteRefusal` rejects request-for-input phrasing.
- Transcripts under `MIN_TRANSCRIPT_CHARS_FOR_AI` = **5000** chars skip the AI call entirely.

Why: a thin-8-K soft refusal ("Please provide the transcript…") overwrote 3 extractive summaries and
shipped in the 7/23 digest. Rejection keeps the extractive summary; repair path
`scripts/repair-desk-note-refusals.ts`.

The upsert echoes every other cached column (full-replace UPSERT — a partial payload silently nulls
`guidance` / `risk_factors`). AI failure keeps the extractive summary.

### 14.5 Digest surface (redesigned 2026-07-20, user decision)

`lib/digest/call-transcripts.ts::composeCallTranscriptsBlock` (sync, never throws) renders last-24h
held/watchlist transcripts in the **MORNING digest only**, as a compact desk-note notice. The block
header is source-aware since 2026-09-06 (`## Call transcripts`, `## Earnings press releases`, or
`## Call transcripts & press releases`): an `edgar_8k` row renders as an "8-K press release" with a
"Filing →" link, and a filing WITHOUT a real AI desk note (`hasDeskNote`, `lib/transcripts/presentation.ts`)
is omitted rather than shipped as a call — better no email than a wrong one:

- When the (heading-demoted) summary has a `**Guidance**` section → Guidance section (900-char cap) +
  a one-line `Tone:` digest + a deep link to Security Detail via `PUSHOVER_LINK_BASE` (plain text
  when unset).
- Extractive-only rows keep the 600-char teaser.

**The raw `guidance` column is NEVER rendered** — `extractGuidance` keyword-matches transcript
paragraphs and on real calls captures the safe-harbor boilerplate + opening Q&A (the 7/20 NFLX
render).

The header carries the call date, COALESCE'd in SQL from sibling rows of the same
`(ticker, year, quarter)` — the AV upgrade row never has `call_date` and its 8-K sibling usually sits
OUTSIDE the 24h window, so the subquery scans the whole table.

Truncation is markdown-span-safe: an odd `**` count closes the span, and `briefingToHtml`'s inline
regex needs same-line closure.

**Rationale:** the user wants reactions/commentary the morning after a print, not the transcript; the
days-late AV desk note is a notice + two takeaways, with full text in-app. TranscriptCard picks new
rows up with zero UI work.

---

## 15. In-app email viewer — read-only, no schema work

- `earnings_emails.ai_output_md` already persists the AI prose.
- `briefingToHtml` is pure (markdown → email-safe HTML).
- The scoreboard rebuilds deterministically from `calendar_events` columns via the exported
  `renderHeadlineTable(event, symbol, phase)`.
- `<EarningsEmailViewer>` modal iframes the full HTML for fidelity.
- Mounted on `EarningsHub` via clickable `EarningsRowChips`, and on `CalendarView`'s expanded panel
  via the `getSentPhasesForEvents` query.

---

## 16. Outbound email = Resend; inbound = Gmail (intentional split)

Shipped 2026-04-29 (`dc9577d`).

### 16.1 Outbound

`lib/email.ts::sendEmail({to, subject, html, fromLocalPart, replyTo?})` is the single Mac-side
outbound entry point. It uses nodemailer over `smtp.resend.com:465`, reads `RESEND_API_KEY` +
`RESEND_FROM_DOMAIN`, and sends `From: "Portfolio Desk" <{localPart}@{domain}>`.

`workers/cron/src/resend.ts::sendEmail(env, opts)` is the Worker mirror, via plain `fetch` to the
Resend REST API.

**Per-call `fromLocalPart` is the only knob** — `briefing` / `digest` / `earnings`, or any new
surface (the domain accepts any local-part).

### 16.2 Inbound — do NOT consolidate to Resend

- `lib/vital-knowledge.ts` + `lib/calendar/briefing.ts` IMAP-fetch newsletters from the user's
  personal Gmail using `GMAIL_ADDRESS` + `GMAIL_APP_PASSWORD`.
- `workers/cron/src/gmail.ts` (now read-only after stripping `sendMessage`) lists Gmail messages in
  the fallback-digest using the `WORKER_GMAIL_*` OAuth refresh-token.

Newsletter senders deliver to a personal inbox, not the verified domain — **keep these split
forever**.

### 16.3 Domain setup

Subdomain isolation: Resend's bounce/return-path is on `send.myportfoliodesk.com` while DKIM signs
the apex — **don't undo this**.

Cloudflare Email Routing catch-all (`*@myportfoliodesk.com`) handles inbound replies for free.

Topic file: `memory/project_resend_email_swap.md`.

---

## 17. Tax export filing-readiness gate (marker-gated, supersedes the blanket NOT-FOR-FILING banner)

Number-trust durable fixes, 2026-08-23 (predecessor: containment `6ae273b`, same day). Spec:
`docs/superpowers/specs/2026-08-23-number-trust-durable-fixes-design.md` (WS1).

The containment-era blanket `-NOT-FOR-FILING` banner is replaced by a fail-closed, per-(account,
tax-year) marker gate — `lib/compute/tax-report.ts`'s `filingReady` and
`lib/compute/tax-convention.ts`'s `getTaxConventionState` / `isYearAccepted`.

- **Generation counter**: `tax_input_generation` (a `settings` row) bumps on every material tax-input
  mutation. Two markers bind to it — `tax_lots_convention = "v2:<generation>"` (stamped by
  `computeTaxLots` as its final in-transaction act: the engine ran under the current true-dollar
  convention — see `docs/reference/conventions-detail.md`) and
  `tax_report_broker_accepted = {generation, coverage: [{accountId, taxYear}]}` (stamped ONLY by
  `scripts/reconcile-tax-report-vs-broker.ts --stamp`, and only on a PASSING reconciliation against
  transcribed statement/IBKR-activity realized figures). A stale generation on either marker reads as
  absent — fail-closed by construction.
- **`filingReady`**: true only when the recompute marker is current AND every account with ANY
  `tax_lot_sales` activity that year (not just the filing-eligible rows — an account whose only
  activity is an engine-owned `RECONCILE_CLOSE` still needs acceptance) is covered by the acceptance
  marker. An empty account universe never vacuously passes.
- **Filename gate**: `buildTaxReportFilename` appends `-NOT-FOR-FILING` unless `filingReady` — the
  single-sourced call site for both the CSV/TXF `Content-Disposition` and the client-side download
  name (`TaxReportCard.tsx`). Never re-derive the filename inline.
- **Never bypass the gate** — there is no override flag. The only way a year's banner clears is
  running the recompute (`scripts/recompute-tax-lots-v2.ts --apply`, rehearsed on a DB copy first)
  and the acceptance harness with `--stamp` against real transcribed broker figures (statement
  realized-gain sections + IBKR annual activity CSV). See the spec's Rollout runbook.
- **Wash-sale W codes stay advisory permanently** — `detectWashSales` is a heuristic 30-day
  same-security scan, not a broker-confirmed 1099-B adjustment, regardless of `filingReady`.
  `washSaleAdvisory` (exported string, `lib/compute/tax-report.ts`) travels with every report surface
  (UI card + CSV trailing note) so a reader never mistakes a "W" code for a reconciled determination.

---

## 18. TWR "reconciliation" is now an independent cross-check, not statement-self-reference

Number-trust durable fixes, 2026-08-23. The prior gap: `reconcileTwrAgainstStatements` compared the
statement TWR against `computeTwr`, which just echoes `monthly_snapshots.twr` back — divergence always
read ~0bp regardless of whether the statement figure was actually right. `lib/compute/dietz.ts`'s
`computeMonthlyDietz` closes that gap by recomputing a Modified Dietz return from the ledger (holdings
+ flows) from first principles; `reconcileTwrAgainstStatements` (`lib/compute/twr-reconcile.ts`) now
compares THAT independent figure against the statement — never `computeTwr`'s passthrough.

Four bands — `consistent` / `investigate` / `not_comparable` / `insufficient` — never a green
"reconciled ✓ / 0bp" claim. **Never re-add that claim without gating it on `band === "consistent"`** —
UI copy (`PerformanceView.tsx`, `TrustStripDrawer.tsx`, `TrustStrip.tsx`) is pinned by
`tests/dashboard/twr-reconcile-labels.test.ts` to disclose the band, never bare "reconciled." Detail:
`docs/reference/conventions-detail.md`'s TWR cross-check contract; API surface:
`docs/reference/api-patterns.md`'s `/api/analysis/trust-state`.

---

## 19. The repository is public: what the 2026-10-09 sweep covered, and what is still open

- **Committed documents and tests carry no real-looking portfolio figures.** On 2026-10-09 the
  committed documents were rewritten to direction-only wording (balances, flows, position sizes
  and lot figures removed; real tickers with real-looking sizes swapped for synthetic names), and
  the committed tests and fixtures had real-looking position data replaced with invented data,
  with every dependent expected value recomputed. No test was removed or skipped. Public market
  data, clearly synthetic examples and plain counts were left. The judgement was by shape:
  nothing under the real-data folders was opened.
- **The rule going forward.** A committed document is direction-only. A committed test uses
  invented positions and figures. Real-figure notes go to gitignored `docs/private/`; repair
  constants go to gitignored `data/repair-configs/`. A landing review scans test diffs for long
  or comma-grouped numbers (CLAUDE.md, "Test fixtures never carry a real figure").
- **OPEN owner item: real-looking data still in committed SOURCE files.** The sweep found these
  and did not edit them, because they sit in the protected import pipeline or are live constants.
  No figure is repeated here; the file list is in `docs/DECISIONS.md`, 2026-10-09 (after
  midnight).
  - An account identifier used as a lookup key in two import parsers, with a comment example in
    a third that matches part of it. This is the most serious one. The fix (move the mapping to
    a gitignored config or the settings table) is an edit inside the import pipeline and needs
    the owner's go-ahead.
  - Repair constants held as live values in two repair scripts, against the rule above; their
    tests mirror them.
  - Comment examples with real-looking fills or amounts in two import parsers and two repair
    scripts.
  - The fixture-regeneration script rebuilds the mock statement fixture from a real statement,
    which would put real figures back into the committed fixture.
  - Git history still holds every original figure from the rewritten documents and tests.
  - One archived to-do file is a long narrative of real-data repairs; a pattern sweep will not
    have caught every prose mention.

## 20. Backups and restore (2026-11-16)

Every backup of the database comes from `takeBackup` (`lib/backup/`). Never `cp` the live database, and never write a copy under the main checkout's `data/`. A repo test (`tests/repo/no-handrolled-db-backups.test.ts`) fails on a hand-rolled copy.

**Which database is "live".** The live database is the main checkout's `data/vanguard.db`, decided by file identity (same device and inode, so a symlinked path counts), wherever the script is run from: the main checkout, a worktree, or a scratch folder. The main checkout is found from where `lib/backup/backup-home.ts` itself lives (a worktree's `.git` file leads back to it), never from the working folder, `DATABASE_PATH` or `VANGUARD_DB_DIR`. So a repair run from a scratch folder with `REPAIR_DB_PATH` pointing at the real file is live, while a worktree's own seeded `data/vanguard.db`, a sandbox reached through `VANGUARD_DB_DIR`, and the test suite's scratch database are not. For an unusual setup (or a test), `VANGUARD_LIVE_DB_PATH` names the live file directly and wins.

**Where backups live.** A backup of the live database goes to `~/portfolio-desk-backups/recent`, is logged in `backup-log.jsonl` (with `source`, the real path of the file copied), and triggers the roll. The `VANGUARD_BACKUP_DIR` environment variable changes the folder. A backup of any other database file (a rehearsal copy, a worktree's database) goes to a `backups` folder beside that file, is not logged, and is never rolled, EXCEPT that nothing is ever written under the main checkout's `data/` folder: a second database file there (for example `data/demo.db`) is refused before anything is written. To back such a file up, pass `backupDir` to choose a place (`VANGUARD_BACKUP_DIR` only moves the live database's backup home). `npm run backup` with no `--db` backs up the live file and prints which file it copied and whether it was classed live.

**Restore notes.** Each live backup makes sure `~/portfolio-desk-backups/HOW-TO-RESTORE.txt` is present and current (it is rewritten when its first, version line changes). A failure to write it never fails the backup. The USB sync copies it.

**Rolling.** Each new live backup triggers a roll. The newest 3 stay loose. Older ones go into `~/portfolio-desk-backups/archives/<YYYY-MM>.tar.zst`, with a `<YYYY-MM>.sha256` list beside it. A loose file is removed only after it is verified inside the archive. If `zstd` is missing, the backup is still taken and the roll is skipped with a warning.

**The folder must support hard links.** The Mac's own disk does; an exFAT or network folder does not. The last step links the verified copy into place so it can never overwrite an existing backup.

**Commands.**

- `npm run backup -- --purpose <slug>`: take one backup now.
- `npm run backup:restore-test`: the restore drill (see below).
- `npm run backup:usb -- --volume "/Volumes/<name>"`: refresh the USB copy. This is manual; nothing is scheduled.
- `npm run storage:report`: warns when the USB copy is missing or older than 35 days, and when free space is under 25 GiB.

**Restore.** Never restore straight over the live database.

1. If the backup is inside an archive, unpack that one member into a scratch folder: `zstd -dc --long=31 <archive> | tar -xf - -C <folder> <member>`. `--long=31` is required.
2. Run `PRAGMA integrity_check` on the extracted file. It must say `ok`.
3. Quit every writer (the app, any dev server, any script).
4. Move the old `vanguard.db`, `vanguard.db-wal` and `vanguard.db-shm` aside (rename them; do not delete them). The `-wal` and `-shm` files must go BEFORE the restored file is put in place, because SQLite would otherwise replay the old side file into the restored copy.
5. Put the restored file in place as `vanguard.db`.
6. Run `PRAGMA integrity_check` on it. It must say `ok`.
7. Start the app.

Run `npm run backup:restore-test` after any month in which backups rolled.

`npm run seed:demo -- --replace` now takes its safety copy through `takeBackup` too.

## 21. IBKR trade date and the evening rollover (2026-11-27)

IBKR books a US-stock fill made at 20:00 Eastern or later to the NEXT trading day, and its statements file it there. The app follows the same rule.

**The rule.** `tradeDateOfExecution` (`lib/calendar/trade-date-rollover.ts`): a statement stamp at or after `TRADE_DATE_ROLLOVER_ET` ("20:00") Eastern, or on a closed day, rolls to the next NYSE trading day. The parser applies it only to Trades rows with Asset Category "Stocks", currency USD, in a statement whose `WhenGenerated` time zone is EST or EDT. Any other row keeps its printed date; an evening or closed-day stamp on such a row adds a warning that says why. Corporate Actions and cash rows are never rolled.

**What stays the clock date.** The source key, so a re-import of an older statement still dedupes. The full stamp is kept in an `IBKR execution time:` note line on every Trades row; read it with `readIbkrExecutionTime`, never by parsing notes by hand.

**Calendar coverage.** `NYSE_FULL_CLOSURES` (Mac and Worker, parity-pinned) lists 2024 to 2027, from the exchange's releases only. A needed roll outside the listed years is refused: the parser keeps the printed date and warns, the repair lists the row. A weekday stamp before 20:00 never needs the calendar. Adding years widens `isMarketClosed` for every caller (volatility, Sharpe, session counts), so it is a published-figure change; record it.

**Replay order.** `ibkrTradeOrderKey` is the one ordering key within a trade date (untimed buys, earlier-day fills that roll onto the date, same-day fills, untimed sells). The lot engine, trade-review replay and the mixed-split repair all call it.

**Stored history.** Rows imported before this rule carry the clock date. `scripts/repair-ibkr-overnight-trade-dates.ts` re-dates them from the original statement files only (a manifest of batch and file), lists what it cannot explain (`no_statement_row`, `date_mismatch`, `out_of_scope`, `calendar_not_covered`, `unreadable_stamp`) and leaves those rows alone. Rehearse on a copy, then recompute tax lots on that copy, before any live apply.

**Evening live writes.** `liveWriteSkipReason` (`lib/calendar/live-write-gate.ts`) stops every live writer (TWS sync, Step 3 price snapshot, streaming Save, Web API holdings and quote prices) from writing rows dated today after 20:00 Eastern on a trading day, checked at the start and again just before the write. Metadata and the quote cache still update. Nothing is ever dated tomorrow.
