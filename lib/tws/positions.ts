import type Database from "better-sqlite3";
import type { IBApiNext, Contract } from "@stoqey/ib";
import { SecType, OptionType } from "@stoqey/ib";
import type { Position } from "@stoqey/ib/dist/api-next";
import type { AccountUpdate } from "@stoqey/ib/dist/api-next/account/account-update";
import { getIbApi } from "./client";
import { nowET, todayET } from "../calendar/date-utils";
import { inRegularSessionET } from "../calendar/market-session";
import { liveWriteSkipReason, type LiveWriteSkipReason } from "../calendar/live-write-gate";
import { upsertSecurity } from "../mutations/securities";
import { removeStaleSameDayTwsHoldings } from "../mutations/same-day-tws-holdings";
import { countStatementGradeRowsOnDate } from "../mutations/closed-equity";
import { computeDailyValuations } from "../compute/daily-valuation";
import { bumpTaxGenerationIfPresent, bumpIfPricesAffectSyntheticCloses } from "../compute/tax-convention";
import type { PositionSyncProgress, PositionSyncResult } from "./types";

// ── Type mappings ────────────────────────────────────────────────

function twsSecTypeToDbType(secType: string | undefined): string {
  // Project convention: securities.security_type is capitalized
  // (Stock / Option / Bond / Mutual Fund / Future / Forex). Lowercase values
  // also work via LOWER()-based comparisons but break direct string equality
  // and surface as inconsistent in queries (memory: feedback_case_sensitivity).
  switch (secType) {
    case SecType.STK: return "Stock";
    case SecType.OPT: return "Option";
    case SecType.BOND: return "Bond";
    case SecType.FUND: return "Mutual Fund";
    case SecType.FUT: return "Future";
    case SecType.CASH: return "Forex";
    default: return "Stock";
  }
}

/** TWS sends contract expiration as YYYYMMDD (e.g. "20260605"); the rest of
 *  our DB stores ISO YYYY-MM-DD. Normalize at the boundary so downstream
 *  code (formatExpiry, scope queries, sort comparisons) sees one format. */
function normalizeExpiry(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  return value; // already ISO or unrecognized — let through
}

function twsSecTypeToAssetClass(secType: string | undefined): string {
  switch (secType) {
    case SecType.OPT: return "option";
    case SecType.BOND:
    case SecType.BILL: return "fixed_income";
    case SecType.FUND: return "fund";
    default: return "equity";
  }
}

// ── Symbol construction ──────────────────────────────────────────

/**
 * Build the canonical symbol for a TWS contract.
 * Options use OCC format to avoid stock/option collisions in upsertSecurity().
 */
export function buildSymbol(contract: Contract): string {
  if (
    contract.secType === SecType.OPT &&
    contract.symbol &&
    contract.strike != null &&
    contract.right
  ) {
    const underlying = (contract.symbol ?? "").padEnd(6, " ");
    const expiry = contract.lastTradeDateOrContractMonth ?? "";
    // TWS sends YYYYMMDD; OCC needs YYMMDD
    const yymmdd = expiry.length >= 8 ? expiry.slice(2, 8) : expiry.slice(2);
    const right = contract.right === OptionType.Put ? "P" : "C";
    const strike = String(Math.round(contract.strike * 1000)).padStart(8, "0");
    return `${underlying}${yymmdd}${right}${strike}`;
  }
  return contract.symbol ?? `UNKNOWN_${contract.conId}`;
}

// ── Observable helpers ───────────────────────────────────────────

const FETCH_TIMEOUT_MS = 15_000;

/** IBKR account code for the personal (non-advisor) account.
 *  getPositions() returns ALL linked accounts — we filter to just this one.
 *  Set IBKR_ACCOUNT_CODE in .env.local to your personal account ID. */
export const IBKR_PERSONAL_ACCOUNT = process.env.IBKR_ACCOUNT_CODE || "UXXXXXXXX";

/** Result from the combined getAccountUpdates() subscription. */
interface AccountData {
  positions: Position[];
  netLiquidation: number | null;
  cashBalance: number | null;
}

/**
 * Fetch positions + account values + market prices in a single TWS subscription.
 * getAccountUpdates() returns Position objects WITH marketPrice/marketValue
 * populated, unlike getPositions() which omits them. It also returns account
 * summary values (NLV, cash), eliminating the need for a separate
 * getAccountSummary() call.
 *
 * Uses a debounce pattern: TWS fires individual updatePortfolio and
 * updateAccountValue events, then signals completion via accountDownloadEnd.
 * We wait 1s after the last emission to capture the complete snapshot.
 */
async function fetchAccountDataFromTws(
  api: IBApiNext,
  accountFilter?: string,
): Promise<AccountData> {
  return new Promise<AccountData>((resolve, reject) => {
    let latestUpdate: AccountUpdate | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let resolved = false;

    const finish = () => {
      if (resolved) return;
      resolved = true;
      clearTimeout(overallTimeout);
      if (debounceTimer) clearTimeout(debounceTimer);
      sub.unsubscribe();
      resolve(extractAccountData(latestUpdate, accountFilter));
    };

    const overallTimeout = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      sub.unsubscribe();
      // Timeout with partial data is OK — return what we have
      resolve(extractAccountData(latestUpdate, accountFilter));
    }, FETCH_TIMEOUT_MS);

    const sub = api.getAccountUpdates(accountFilter).subscribe({
      next: (update) => {
        latestUpdate = update.all;

        // Detect accountDownloadEnd: TWS emits { all } with no added/changed/removed
        // after the initial snapshot is fully delivered. This is the fastest resolution path.
        if (!update.added && !update.changed && !update.removed) {
          finish();
          return;
        }

        // Fallback debounce for incremental updates: wait 1s after last emission.
        // This covers edge cases where accountDownloadEnd might not fire.
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(finish, 1_000);
      },
      error: (err) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(overallTimeout);
        if (debounceTimer) clearTimeout(debounceTimer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    });
  });
}

/** Extract positions and account values from an AccountUpdate snapshot. */
function extractAccountData(
  update: AccountUpdate | null,
  accountFilter?: string,
): AccountData {
  if (!update) {
    return { positions: [], netLiquidation: null, cashBalance: null };
  }

  // Extract positions (with marketPrice populated)
  const positions: Position[] = [];
  if (update.portfolio) {
    for (const [acctId, acctPositions] of update.portfolio) {
      if (accountFilter && acctId !== accountFilter) continue;
      positions.push(...acctPositions);
    }
  }

  // Extract account summary values
  let netLiquidation: number | null = null;
  let cashBalance: number | null = null;
  if (update.value) {
    for (const [acctId, tags] of update.value) {
      if (accountFilter && acctId !== accountFilter) continue;
      const nlvValues = tags.get("NetLiquidation");
      const cashValues = tags.get("TotalCashValue");
      // Try USD first, then BASE (for accounts with non-USD base)
      const nlv = nlvValues?.get("USD")?.value ?? nlvValues?.get("BASE")?.value;
      const cash = cashValues?.get("USD")?.value ?? cashValues?.get("BASE")?.value;
      if (nlv != null) {
        netLiquidation = parseFloat(nlv);
        cashBalance = cash != null ? parseFloat(cash) : 0;
      }
    }
  }

  return { positions, netLiquidation, cashBalance };
}

// ── Main sync function ───────────────────────────────────────────

export async function syncPortfolio(
  db: Database.Database,
  options?: {
    onProgress?: (progress: PositionSyncProgress) => void;
    /** IBKR account code to filter positions. Defaults to personal account. */
    ibkrAccountCode?: string;
    /** ET market date to stamp + guard on. Defaults to todayET(clock()); injectable for tests. */
    asOfDate?: string;
    /** Wall clock for the live-write gate (start and before the write). Injectable for tests. */
    clock?: () => Date;
  },
): Promise<PositionSyncResult> {
  const api = getIbApi();
  if (!api) {
    throw new Error("TWS not connected");
  }

  const onProgress = options?.onProgress;

  // Look up IBKR account
  const account = db
    .prepare("SELECT id FROM accounts WHERE name = 'IBKR'")
    .get() as { id: number } | undefined;
  if (!account) {
    throw new Error("IBKR account not found in database");
  }
  const accountId = account.id;
  // Eastern market day, the same stamp lib/tws/snapshot.ts uses. A UTC slice
  // dated an evening sync (after 20:00 Eastern) tomorrow: holdings, prices and
  // the account snapshot all landed on a day that had not started.
  const clock = options?.clock ?? (() => new Date());
  const startedAt = clock();
  const today = options?.asOfDate ?? todayET(startedAt);

  // Live-write gate (DECISIONS 2026-10-26 item 1; plan 2026-11-27 D6/D7), the
  // same rule as the snapshot-price step (lib/tws/snapshot.ts) and the IBKR
  // Web API writers (lib/ibkr/refresh.ts): on a weekend or full-closure
  // holiday, or from 20:00 Eastern on a trading day (new fills then belong to
  // the next trade date), no holdings, price or live-snapshot row is dated
  // today. A closed-day marketPrice / NetLiquidation is a frozen tick, not a
  // close, and a closed-day holdings row would become the "latest live
  // snapshot". Security metadata (upsertSecurity, ib_con_id) still updates.
  // Checked here and again right before the write transaction below.
  let skippedReason: LiveWriteSkipReason | null = liveWriteSkipReason(today, startedAt);

  // A broker mark is today's price only inside today's regular session
  // (2026-12-08). Before the open and after the close the portfolio mark is
  // a stale or extended-hours figure, and storing it under today is how TWS
  // rows came to show the previous session's close. Outside the session the
  // last in-session row stands for today; the snapshot step stores the
  // official close under its own session (lib/tws/snapshot.ts,
  // datedSnapshotPrices). A foreign listing keeps the old rule, as there.
  const marksAreToday = inRegularSessionET(today, nowET(startedAt));

  const accountCode = options?.ibkrAccountCode ?? IBKR_PERSONAL_ACCOUNT;

  // Phase 1: Fetch positions + account values + market prices in one call
  onProgress?.({ phase: "positions", message: "Fetching portfolio from TWS..." });
  const accountData = await fetchAccountDataFromTws(api, accountCode);
  const { positions } = accountData;

  // Phase 2: Commit positions to database
  onProgress?.({
    phase: "committing",
    message: `Processing ${positions.length} positions...`,
    total: positions.length,
  });

  let securitiesCreated = 0;
  let securitiesUpdated = 0;
  let positionsSynced = 0;
  let pricesSaved = 0;

  const upsertHolding = db.prepare(
    `INSERT OR REPLACE INTO holdings
     (account_id, security_id, quantity, cost_basis, as_of_date, source_key)
     VALUES (?, ?, ?, ?, ?, ?)`
  );

  const updateConId = db.prepare(
    `UPDATE securities SET ib_con_id = ? WHERE id = ? AND ib_con_id IS NULL`
  );

  const upsertPrice = db.prepare(
    `INSERT OR REPLACE INTO prices (security_id, date, close_price, source)
     VALUES (?, ?, ?, 'tws')`
  );

  const existingSecurityIds = new Set(
    (db.prepare("SELECT id FROM securities").all() as { id: number }[]).map(r => r.id)
  );

  // Map securityId → marketPrice for saving prices after position commit
  const priceMap = new Map<number, number>();

  // Security IDs present in THIS sync — used to clear same-day ghost rows
  // left by earlier intraday syncs (positions closed between syncs linger
  // because the upsert never deletes and zero-quantity positions are skipped).
  const syncedSecurityIds: number[] = [];
  let staleRowsRemoved = 0;

  // Second check, right before the write (D7): the TWS fetch above can take
  // seconds, and a request that started at 19:59 must not write at 20:01.
  skippedReason ??= liveWriteSkipReason(today, clock());
  const skipDated = skippedReason !== null;

  db.transaction(() => {
    // Pre-state read (spec 2026-08-31 §4, T3; narrowed by spec 2026-10-02
    // statement-only synthetic closes §2.3): captured at the TOP of the
    // transaction, before any write. computeTaxLots reads statement-grade
    // holdings only, so the only holdings change this live writer can make
    // to a tax input is an `INSERT OR REPLACE` that consumes a same-date
    // statement-grade row (a `:stmt`/legacy tombstone or a statement row
    // dated today). Live-row supersession, newer-date re-buys over a
    // tombstone and `:live` tombstone replacement change nothing the engine
    // reads and no longer bump.
    const stmtGradeBefore = countStatementGradeRowsOnDate(db, accountId, today);
    const pricePairs: { securityId: number; date: string }[] = [];

    for (let i = 0; i < positions.length; i++) {
      const pos = positions[i];

      // Skip zero-quantity positions (recently closed)
      if (pos.pos === 0) continue;

      const contract = pos.contract;
      const symbol = buildSymbol(contract);
      const dbType = twsSecTypeToDbType(contract.secType);
      const assetClass = twsSecTypeToAssetClass(contract.secType);

      // Build option-specific params
      const isOption = contract.secType === SecType.OPT;

      // Only seed `name` when it provides information beyond the symbol
      // itself (options: localSymbol carries strike/expiry; stocks: localSymbol
      // == ticker, which echoes the symbol cell and trips the duplicate-symbol
      // guard in Today / PositionRisk). enrichSecurities() backfills the real
      // company name from contractDetails.longName.
      const localSymbol = contract.localSymbol;
      const initialName =
        localSymbol && localSymbol !== symbol ? localSymbol : undefined;

      const currency = (contract.currency && contract.currency.trim() ? contract.currency : "USD").toUpperCase();
      const multiplier = contract.multiplier ? Number(contract.multiplier) : undefined;

      const securityId = upsertSecurity(db, {
        symbol,
        name: initialName,
        securityType: dbType,
        assetClass,
        underlyingSymbol: isOption ? contract.symbol : undefined,
        strikePrice: isOption ? contract.strike : undefined,
        expirationDate: isOption ? normalizeExpiry(contract.lastTradeDateOrContractMonth) : undefined,
        optionType: isOption
          ? (contract.right === OptionType.Put ? "PUT" : "CALL")
          : undefined,
        multiplier,
        currency,
      });

      if (!existingSecurityIds.has(securityId)) {
        securitiesCreated++;
        existingSecurityIds.add(securityId);
      }

      // Update ib_con_id if not already set
      if (contract.conId) {
        const changes = updateConId.run(contract.conId, securityId);
        if (changes.changes > 0) securitiesUpdated++;
      }

      if (skipDated) continue; // metadata only when the gate says so (see above)

      // Upsert holding
      const costBasis = pos.avgCost != null ? pos.pos * pos.avgCost : null;
      const sourceKey = `tws-${accountId}-${securityId}-${today}`;
      upsertHolding.run(accountId, securityId, pos.pos, costBasis, today, sourceKey);
      syncedSecurityIds.push(securityId);

      // Collect market prices from getAccountUpdates() (not available from getPositions)
      if (pos.marketPrice != null && pos.marketPrice > 0 && (marksAreToday || currency !== "USD")) {
        priceMap.set(securityId, pos.marketPrice);
      }

      // FX: TWS `Position.marketValue` is NATIVE currency, not USD-base —
      // VERIFIED live 2026-09-14 (a JPY position derived exactly 1.0, and
      // upsertFxRate's precedence guard didn't stop it because no
      // `ibkr_ledger` rate existed yet for JPY, corrupting the yen position
      // to 1 yen = 1 dollar). So the TWS sync never derives or writes
      // fx_rates. Rates come from the IBKR Web API ledger
      // (lib/ibkr/map-positions.ts::extractLedgerFxRates, source
      // 'ibkr_ledger', written by lib/ibkr/refresh.ts) or a manual repair via
      // scripts/repair-fx-rate.ts.

      positionsSynced++;

      onProgress?.({
        phase: "committing",
        message: `${symbol} — ${pos.pos} shares`,
        current: i + 1,
        total: positions.length,
      });
    }

    // Clear ghost rows from earlier syncs today (shrink-guarded inside).
    // Skipped when the gate held the dated rows back: this sync wrote no row
    // for today, so an empty syncedSecurityIds must not be read as "every
    // position closed".
    const cleanup = skipDated
      ? { deleted: 0, skipped: false }
      : removeStaleSameDayTwsHoldings(db, {
          accountId,
          asOfDate: today,
          syncedSecurityIds,
        });
    staleRowsRemoved = cleanup.deleted;
    // No bump: the ghost cleanup deletes only live `tws-` rows, which the
    // statement-only synthetic-close anchor never reads (spec 2026-10-02
    // §2.3). Reverting a pair to an older tombstone is a live-data event.
    if (cleanup.skipped) {
      console.warn(
        `[syncPortfolio] Same-day ghost cleanup skipped — sync returned ${syncedSecurityIds.length} positions vs existing tws rows (partial sync suspected)`
      );
    } else if (cleanup.deleted > 0) {
      console.log(`[syncPortfolio] Removed ${cleanup.deleted} same-day ghost holdings row(s)`);
    }

    // Phase 2.5: Save market prices (included in getAccountUpdates response).
    // MERGED into this same transaction (spec §4, atomicity rule) — this used
    // to be a separate db.transaction() run after this one committed, which
    // meant a price-write failure could not roll back an already-committed
    // holdings/tombstone-supersession write from the same sync.
    if (priceMap.size > 0) {
      onProgress?.({ phase: "prices", message: `Saving ${priceMap.size} market prices...` });
      for (const [securityId, price] of priceMap) {
        upsertPrice.run(securityId, today, price);
        pricesSaved++;
        pricePairs.push({ securityId, date: today });
      }
      console.log(`[syncPortfolio] Saved ${pricesSaved} market prices from getAccountUpdates()`);
    }

    // Transition detection + bump — inside the same transaction as the
    // writes: a mid-transaction throw rolls both back together. `INSERT OR
    // REPLACE` consumes a same-date statement-grade row by replacing it, so
    // a drop in the statement-grade count is the one holdings change here
    // that moves the synthetic-close anchor.
    const stmtGradeAfter = countStatementGradeRowsOnDate(db, accountId, today);
    if (stmtGradeAfter < stmtGradeBefore) bumpTaxGenerationIfPresent(db);
    bumpIfPricesAffectSyntheticCloses(db, pricePairs);
  })();

  // Phase 3: Save account summary (already fetched via getAccountUpdates)
  const { netLiquidation, cashBalance } = accountData;
  let snapshotInserted = false;

  if (skippedReason === "market_closed") {
    console.log(
      `[syncPortfolio] Market closed on ${today}: security metadata updated; no holdings, price or account snapshot row written`,
    );
  } else if (skippedReason === "after_trade_date_rollover") {
    console.log(
      `[syncPortfolio] After 20:00 Eastern on ${today}: security metadata updated; no holdings, price or account snapshot row written (after_trade_date_rollover)`,
    );
  } else if (netLiquidation != null) {
    onProgress?.({ phase: "account_summary", message: "Saving account summary..." });

    try {
      // Insert as a monthly_snapshots anchor — the cash inference in
      // computeDailyValuations will pick this up automatically. Statement-sourced
      // rows (ibkr-activity, canonical, vanguard-pdf) are authoritative for
      // month-end values, so this TWS upsert only writes when no statement row
      // exists for this date OR when the existing row is itself a TWS/manual
      // placeholder. Pre-2026-05-04 this used OR REPLACE and a 30-min TWS sync
      // could silently clobber the rich IBKR statement snapshot (starting_value,
      // twr, deposits, etc.) with a sparse TWS-only row.
      db.prepare(
        `INSERT INTO monthly_snapshots (account_id, month_end_date, total_value, cash_value, source)
         VALUES (?, ?, ?, ?, 'tws')
         ON CONFLICT(account_id, month_end_date) DO UPDATE SET
           total_value = excluded.total_value,
           cash_value = excluded.cash_value,
           source = excluded.source
         WHERE monthly_snapshots.source IN ('tws', 'manual')`
      ).run(accountId, today, netLiquidation, cashBalance);
      snapshotInserted = true;
    } catch (err) {
      console.warn("[syncPortfolio] Snapshot insert failed:", err);
    }
  }

  // Phase 4: Recompute daily valuations
  onProgress?.({ phase: "recomputing", message: "Recomputing valuations..." });

  let valuationsRecomputed = false;
  try {
    computeDailyValuations(db);
    valuationsRecomputed = true;
  } catch {
    // Non-critical
  }

  return {
    positionsSynced,
    securitiesCreated,
    securitiesUpdated,
    pricesSaved,
    netLiquidation,
    cashBalance,
    snapshotInserted,
    valuationsRecomputed,
    staleRowsRemoved,
    skippedReason,
  };
}
