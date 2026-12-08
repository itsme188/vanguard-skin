import type Database from "better-sqlite3";
import { MarketDataType, SecType, IBApiTickType } from "@stoqey/ib";
import { getIbApi } from "./client";
import { setMarketDataTypeCounted } from "./market-data-type";
import { mapSecurityType } from "./security-type-map";
import { todayET, nowET } from "@/lib/calendar/date-utils";
import { previousTradingDay } from "@/lib/calendar/market-holidays";
import { inRegularSessionET } from "@/lib/calendar/market-session";
import { TRADE_DATE_ROLLOVER_ET } from "@/lib/calendar/trade-date-rollover";
import { liveWriteSkipReason } from "@/lib/calendar/live-write-gate";
import { bumpIfPricesAffectSyntheticCloses } from "@/lib/compute/tax-convention";
import type { PriceFetchProgress, SnapshotPriceResult } from "./types";
import { getLiveHeldOptionUnderlyings } from "./option-underlyings";

/**
 * Price extraction priority — TIME-AWARE (qa: net-2026-08-06-ah-close-poisoning).
 *
 * During the 09:30-16:00 ET regular session LAST is the current live trade
 * price and should win. But the 30-min background sync also runs AFTER the
 * close (and before the open), when LAST is a stale/after-hours print, NOT
 * the official session close — CLOSE must win there, or an after-hours tape
 * print gets stored as "the day's close" via `INSERT OR REPLACE`. Verified
 * damage before this fix: NET 2026-08-06 stored 330.00 (an after-earnings AH
 * spike) vs the real 284.43 RTH close, a +15.9% error; ~14 (symbol, date)
 * rows were >1% off across 3 weeks. This poisoned the evening-email anomaly
 * engine, valuations, betas, and charts.
 *
 * `tickPriorityFor` is the single source of truth for the ordering and is a
 * pure function of the ET wall-clock time, so it's unit-testable without
 * TWS. DELAYED_* variants fire when the user lacks real-time subscriptions
 * for that exchange and keep the same relative ordering as their real-time
 * counterpart in both regimes.
 *
 * Foreign listings (e.g. the KRX-listed 402340) run their own sessions, but
 * this fix keys on US RTH only — it still improves them, since their
 * contamination came from the same blanket LAST-first preference. Building
 * per-exchange session logic is out of scope; see repair script header for
 * the one-time backfill of already-poisoned rows.
 */
export function tickPriorityFor(nowEt: string): Array<{ tick: number; label: string }> {
  const RTH_ORDER: Array<{ tick: number; label: string }> = [
    { tick: IBApiTickType.LAST, label: "LAST" },
    { tick: IBApiTickType.CLOSE, label: "CLOSE" },
    { tick: IBApiTickType.DELAYED_LAST, label: "DELAYED_LAST" },
    { tick: IBApiTickType.DELAYED_CLOSE, label: "DELAYED_CLOSE" },
  ];
  const OUTSIDE_RTH_ORDER: Array<{ tick: number; label: string }> = [
    { tick: IBApiTickType.CLOSE, label: "CLOSE" },
    { tick: IBApiTickType.DELAYED_CLOSE, label: "DELAYED_CLOSE" },
    { tick: IBApiTickType.LAST, label: "LAST" },
    { tick: IBApiTickType.DELAYED_LAST, label: "DELAYED_LAST" },
  ];
  // Half-open [09:30, 16:00) — safe as a plain string compare because nowEt
  // is always zero-padded HH:MM on a 24h clock (see nowET()). At exactly
  // 16:00 the closing print is authoritative, so the boundary itself counts
  // as OUTSIDE regular trading hours (CLOSE-first).
  const inRth = nowEt >= "09:30" && nowEt < "16:00";
  return inRth ? RTH_ORDER : OUTSIDE_RTH_ORDER;
}

/** One price the snapshot will store, and the date it describes. */
export interface DatedSnapshotPrice {
  date: string;
  price: number;
  tick: string;
}

/**
 * Which prices a snapshot stores, and under which dates (2026-12-08).
 *
 * IBKR's CLOSE tick is "the last available closing price for the previous
 * day". Until about 20:15 Eastern that is the PREVIOUS session's close, not
 * today's: checked against the daily bars for every TWS row stored since
 * August, a run that ended before 20:00 stored the previous session's close
 * (or a figure within a few hundredths of a percent of it) and essentially
 * never today's. The old code stamped it with today's date, so once the
 * 20:00 live-write gate removed the late runs that used to overwrite it,
 * nearly every day's row showed the day before's close.
 *
 * The rule for a US-dollar listing (stocks, ETFs, bonds and every option):
 *   - LAST, else DELAYED_LAST, is today's price, and only during today's
 *     regular session (09:30 to the day's close, early closes included).
 *     Outside it LAST is a pre-market or after-hours print (the NET
 *     2026-08-06 poisoning) and is never stored.
 *   - CLOSE, else DELAYED_CLOSE, read before the 20:00 rollover, is the
 *     previous trading day's close and is stored under that day, whatever
 *     the time (before the open, during the session, after the close). This
 *     also replaces the previous day's last intraday mark with its close.
 *   - A close read at or after 20:00 (reachable only with an explicit past
 *     `asOfDate`; the live-write gate stops a run for today) is today's.
 *
 * A foreign listing keeps the old rule (`tickPriorityFor`, stamped today):
 * its exchange closes on its own clock, and a KRX close read after the US
 * close does describe the Eastern day it is stamped with.
 */
export function datedSnapshotPrices(
  ticks: ReadonlyMap<number, { value?: number | null } | undefined>,
  ctx: { today: string; nowEt: string; usdListing: boolean },
): DatedSnapshotPrice[] {
  const first = (order: Array<{ tick: number; label: string }>) => {
    for (const { tick, label } of order) {
      const v = ticks.get(tick)?.value;
      if (v != null && v > 0) return { price: v, tick: label };
    }
    return null;
  };

  if (!ctx.usdListing) {
    const hit = first(tickPriorityFor(ctx.nowEt));
    return hit ? [{ date: ctx.today, ...hit }] : [];
  }

  const out: DatedSnapshotPrice[] = [];
  const close = first([
    { tick: IBApiTickType.CLOSE, label: "CLOSE" },
    { tick: IBApiTickType.DELAYED_CLOSE, label: "DELAYED_CLOSE" },
  ]);
  if (close) {
    const closeDate =
      ctx.nowEt < TRADE_DATE_ROLLOVER_ET ? previousTradingDay(ctx.today) : ctx.today;
    out.push({ date: closeDate, ...close });
  }
  if (inRegularSessionET(ctx.today, ctx.nowEt)) {
    const session = first([
      { tick: IBApiTickType.LAST, label: "LAST" },
      { tick: IBApiTickType.DELAYED_LAST, label: "DELAYED_LAST" },
    ]);
    // Never two figures for one date: today's session price wins over a
    // close dated today (only possible with an explicit past asOfDate).
    if (session) {
      const i = out.findIndex((w) => w.date === ctx.today);
      if (i >= 0) out.splice(i, 1);
      out.push({ date: ctx.today, ...session });
    }
  }
  return out;
}

/** Max concurrent snapshot requests — well under IB's ~100 market data line limit. */
const BATCH_SIZE = 10;

/** Per-snapshot timeout (11s collection + 4s margin). */
const SNAPSHOT_TIMEOUT_MS = 15_000;

interface SecurityRow {
  id: number;
  symbol: string;
  security_type: string | null;
  ib_con_id: number | null;
  currency: string | null;
}

/**
 * Fetch current prices via market data snapshots (NOT subject to historical
 * rate limits). Processes securities in parallel batches for ~2 min total.
 */
export async function fetchSnapshotPrices(
  db: Database.Database,
  options?: {
    securityIds?: number[];
    onProgress?: (progress: PriceFetchProgress) => void;
    /** ET market date to stamp + guard on. Defaults to todayET(); injectable for tests. */
    asOfDate?: string;
    /** ET wall-clock HH:MM used to pick tick priority. Defaults to nowET(); injectable for tests. */
    nowEt?: string;
    /** Wall clock for the live-write gate (start and before the write). Injectable for tests. */
    clock?: () => Date;
  },
): Promise<SnapshotPriceResult[]> {
  const api = getIbApi();
  if (!api) {
    throw new Error("TWS not connected");
  }

  // Date is the ET market day, NOT a runtime-local/UTC date. Root cause of the
  // 2026-05-29 "Significant Moves" bug: a late-ET sync stamped a (Wednesday-
  // frozen) snapshot under the wrong day via `new Date().toISOString()` in UTC,
  // and weekend syncs wrote phantom non-trading-day rows (e.g. Sunday 5/31).
  const clock = options?.clock ?? (() => new Date());
  const startedAt = clock();
  const today = options?.asOfDate ?? todayET(startedAt);

  // Never write prices on a market-closed day. The daily-close series these
  // rows feed (anomaly engine + valuations) must contain ONLY real trading-day
  // closes — a weekend/holiday snapshot is a stale frozen tick, not a close.
  // From 20:00 Eastern on a trading day the same holds (plan 2026-11-27 D6):
  // overnight trading has begun and its fills belong to the next trade date.
  // The gate is checked again right before the write transaction below (D7).
  if (liveWriteSkipReason(today, startedAt) !== null) {
    return [];
  }

  // Enable delayed/frozen data so after-hours snapshots still return prices.
  // (Kept intentionally: the 5/29 bug was the wrong DATE, not delayed values —
  // the frozen close matched the real close to within 0.2%. Coverage across
  // unsubscribed names is preserved; the engine compares same-date pairs so a
  // correctly-dated frozen close is sound. Official-bar capture is the next
  // accuracy increment if byte-perfect closes are ever needed.)
  setMarketDataTypeCounted(api, MarketDataType.DELAYED_FROZEN);

  // Computed ONCE per run (not per security) — the whole batch shares the
  // same instant's session regime: the start clock reading, so an injected
  // clock drives the tick choice and the dating too.
  const runNowEt = options?.nowEt ?? nowET(startedAt);

  let securities: SecurityRow[];
  if (options?.securityIds?.length) {
    const placeholders = options.securityIds.map(() => "?").join(",");
    securities = db
      .prepare(
        `SELECT id, symbol, security_type, ib_con_id, currency FROM securities WHERE id IN (${placeholders})`,
      )
      .all(...options.securityIds) as SecurityRow[];
  } else {
    // Fetch snapshot prices for ALL held securities with ib_con_id across all accounts.
    // Includes stocks, ETFs, mutual funds, options, and bonds.
    // Requires enrichment to have been run first (populates ib_con_id).
    securities = db
      .prepare(
        `SELECT DISTINCT s.id, s.symbol, s.security_type, s.ib_con_id, s.currency
         FROM securities s
         JOIN holdings h ON h.security_id = s.id AND h.quantity > 0
         WHERE s.ib_con_id IS NOT NULL`,
      )
      .all() as SecurityRow[];

    // Plus the underlying of every held live option (owner ruling
    // 2026-10-07): an option whose underlying is not itself held had no
    // price for it, so scenario repricing could not model the option. Broker
    // only, same request and same write path as every row above. Appended
    // after the held rows (their order is unchanged); a row already in the
    // list is not added twice; a row with no contract id waits for the
    // enrichment step to resolve one. These rows are priced, never held.
    // A failure in this extra set must never cost the held rows their prices.
    try {
      const seen = new Set(securities.map((s) => s.id));
      for (const u of getLiveHeldOptionUnderlyings(db, today)) {
        if (u.ib_con_id == null || seen.has(u.id)) continue;
        seen.add(u.id);
        securities.push({
          id: u.id,
          symbol: u.symbol,
          security_type: u.security_type,
          ib_con_id: u.ib_con_id,
          currency: u.currency,
        });
      }
    } catch (err) {
      console.error("[fetchSnapshotPrices] Option-underlying selection failed:", err instanceof Error ? err.message : err);
    }
  }

  const upsertPrice = db.prepare(`
    INSERT OR REPLACE INTO prices (security_id, date, close_price, source)
    VALUES (?, ?, ?, 'tws')
  `);

  const results: SnapshotPriceResult[] = [];
  const onProgress = options?.onProgress;
  let doneCount = 0;
  // Collected across all batches; the actual DB write is deferred to ONE
  // synchronous transaction after every async fetch has settled (spec §4,
  // atomicity rule) — do not write per-security as each promise resolves,
  // or a later security's write failure can't roll back an earlier one.
  const pendingWrites: { securityId: number; date: string; price: number }[] = [];

  // Process in parallel batches
  for (let batchStart = 0; batchStart < securities.length; batchStart += BATCH_SIZE) {
    const batch = securities.slice(batchStart, batchStart + BATCH_SIZE);

    const promises = batch.map(async (sec, batchIdx) => {
      const globalIdx = batchStart + batchIdx;

      onProgress?.({
        current: globalIdx + 1,
        total: securities.length,
        symbol: sec.symbol,
        status: "fetching",
      });

      const secType = mapSecurityType(sec.security_type);
      // Options stay USD (listed equity/index options are USD-denominated
      // regardless of the underlying's currency); other types use the
      // security's own stored currency so a KRW contract like 402340 isn't
      // queried as if it were USD (Task 6: foreign-currency valuation).
      const currency = secType === SecType.OPT ? "USD" : sec.currency || "USD";
      const contract = sec.ib_con_id
        ? { conId: sec.ib_con_id, secType, exchange: "SMART", currency }
        : { symbol: sec.symbol, secType, exchange: "SMART", currency };

      try {
        const snapshot = await Promise.race([
          api.getMarketDataSnapshot(contract, "", false),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`Snapshot timeout after ${SNAPSHOT_TIMEOUT_MS / 1000}s`)),
              SNAPSHOT_TIMEOUT_MS,
            ),
          ),
        ]);

        // Which prices to store, and under which dates (datedSnapshotPrices).
        const writes = datedSnapshotPrices(snapshot, {
          today,
          nowEt: runNowEt,
          usdListing: currency === "USD",
        });
        // The result reports today's price when there is one, else the close.
        const primary = writes.find((w) => w.date === today) ?? writes[0] ?? null;
        const price = primary?.price ?? null;

        const result: SnapshotPriceResult = {
          symbol: sec.symbol,
          securityId: sec.id,
          price,
          tickType: primary?.tick ?? "NONE",
          priceDate: primary?.date ?? null,
        };

        for (const w of writes) {
          pendingWrites.push({ securityId: sec.id, date: w.date, price: w.price });
        }

        doneCount++;
        onProgress?.({
          current: globalIdx + 1,
          total: securities.length,
          symbol: sec.symbol,
          status: price !== null ? "done" : "no_price",
          result: {
            symbol: sec.symbol,
            securityId: sec.id,
            barsInserted: writes.length,
            barsSkipped: 0,
            dateRange:
              writes.length > 0
                ? {
                    from: writes.reduce((m, w) => (w.date < m ? w.date : m), writes[0].date),
                    to: writes.reduce((m, w) => (w.date > m ? w.date : m), writes[0].date),
                  }
                : null,
          },
        });

        return result;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "Unknown error";
        doneCount++;

        onProgress?.({
          current: globalIdx + 1,
          total: securities.length,
          symbol: sec.symbol,
          status: "error",
          result: {
            symbol: sec.symbol,
            securityId: sec.id,
            barsInserted: 0,
            barsSkipped: 0,
            dateRange: null,
            error: errMsg,
          },
        });

        return {
          symbol: sec.symbol,
          securityId: sec.id,
          price: null,
          tickType: "ERROR",
          error: errMsg,
        } satisfies SnapshotPriceResult;
      }
    });

    const batchResults = await Promise.allSettled(promises);
    for (const settled of batchResults) {
      if (settled.status === "fulfilled") {
        results.push(settled.value);
      }
    }
  }

  // Persist every accumulated write + the synthetic-close bump in one
  // synchronous transaction (spec §4) — all fetches have already settled by
  // this point, so this is a pure DB tail with no further awaiting.
  // Second gate check (D7): the batches above take up to ~2 minutes, and a
  // run that started at 19:59 must not store prices dated today at 20:01.
  // Nothing is stored, so nothing is returned either (the same shape as the
  // skip at the start): callers count the results as prices updated.
  const lateSkip = pendingWrites.length > 0 ? liveWriteSkipReason(today, clock()) : null;
  if (lateSkip !== null) {
    console.log(
      `[fetchSnapshotPrices] ${lateSkip} reached before the write: ${pendingWrites.length} price(s) for ${today} not stored`,
    );
  } else if (pendingWrites.length > 0) {
    db.transaction(() => {
      for (const w of pendingWrites) upsertPrice.run(w.securityId, w.date, w.price);
      bumpIfPricesAffectSyntheticCloses(
        db,
        pendingWrites.map(({ securityId, date }) => ({ securityId, date })),
      );
    })();
  }

  // Reset to real-time for subsequent requests
  try {
    setMarketDataTypeCounted(api, MarketDataType.REALTIME);
  } catch {
    // Ignore — non-critical
  }

  return lateSkip !== null ? [] : results;
}
