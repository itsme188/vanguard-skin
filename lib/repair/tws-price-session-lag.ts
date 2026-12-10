/**
 * Repair stored TWS price rows that carry the PREVIOUS session's close
 * (docs/DECISIONS.md 2026-12-08, "TWS prices dated by the session they
 * describe").
 *
 * Before that fix, a TWS snapshot read outside the regular session took IBKR's
 * CLOSE tick and stamped it with today's date. Until about 20:15 Eastern that
 * tick is the previous session's close, so a row dated D held D-1's close.
 *
 * Evidence is the stored daily bars (`ohlcv_bars`, '1 day'), which are the
 * official closes to the cent (checked live 2026-12-08). A row is repaired only
 * when ALL of these hold:
 *   - source 'tws', a US-dollar security, dated before the Eastern today;
 *   - a priced bar exists on the row's own date AND on `previousTradingDay(date)`;
 *   - the stored price equals the previous session's bar close within a tenth
 *     of a cent (stored floats such as 359.48999 for 359.49) and differs from
 *     its own day's bar close by at least that much;
 *   - no split or reverse split of the security takes effect after the row's
 *     date (bars are restated to today's share basis; the stored row is not).
 * The new price is the own day's bar close. Every other row is left alone and
 * counted by reason: a half-cent midpoint or an intraday mark is not the
 * stale-close signature this rule proves.
 *
 * Writes `prices.close_price` only. The caller recomputes daily valuations.
 */
import type Database from "better-sqlite3";
import { PRICED_BAR_SQL } from "@/lib/queries/ohlcv";
import { previousTradingDay } from "@/lib/calendar/market-holidays";
import { todayET } from "@/lib/calendar/date-utils";

/** A tenth of a cent: wide enough for float storage, narrow enough to refuse a half-cent midpoint. */
export const SAME_CLOSE_TOLERANCE = 0.001;

export type TwsPriceRowReason =
  | "repair"
  | "matches_own_close"
  | "near_previous_close"
  | "other_value"
  | "no_own_bar"
  | "no_previous_bar"
  | "split_after_date"
  | "not_usd"
  | "today_or_later";

export interface TwsPriceRepairItem {
  priceId: number;
  securityId: number;
  date: string;
  oldPrice: number;
  newPrice: number;
}

export interface TwsPriceSessionLagPlan {
  today: string;
  scanned: number;
  counts: Record<TwsPriceRowReason, number>;
  /** Repair candidates per calendar month of the row's date (YYYY-MM). */
  repairByMonth: Record<string, number>;
  items: TwsPriceRepairItem[];
}

interface PriceRow {
  id: number;
  security_id: number;
  date: string;
  close_price: number;
  currency: string;
}

function emptyCounts(): Record<TwsPriceRowReason, number> {
  return {
    repair: 0,
    matches_own_close: 0,
    near_previous_close: 0,
    other_value: 0,
    no_own_bar: 0,
    no_previous_bar: 0,
    split_after_date: 0,
    not_usd: 0,
    today_or_later: 0,
  };
}

export function planTwsPriceSessionLagRepair(
  db: Database.Database,
  opts: { today?: string } = {},
): TwsPriceSessionLagPlan {
  const today = opts.today ?? todayET();
  const rows = db
    .prepare(
      `SELECT p.id, p.security_id, p.date, p.close_price, UPPER(COALESCE(s.currency, 'USD')) AS currency
         FROM prices p JOIN securities s ON s.id = p.security_id
        WHERE p.source = 'tws'
        ORDER BY p.security_id, p.date`,
    )
    .all() as PriceRow[];

  const barClose = db.prepare(
    `SELECT close FROM ohlcv_bars
      WHERE security_id = ? AND bar_date = ? AND bar_size = '1 day' AND ${PRICED_BAR_SQL}`,
  );
  const lastSplit = new Map<number, string | null>();
  const splitAfter = db.prepare(
    `SELECT MAX(effective_date) AS d FROM corporate_actions
      WHERE security_id = ? AND UPPER(action_type) IN ('SPLIT', 'REVERSE_SPLIT')`,
  );
  const splitTxn = db.prepare(
    `SELECT MAX(trade_date) AS d FROM transactions WHERE security_id = ? AND UPPER(type) = 'SPLIT'`,
  );
  const latestSplitDate = (securityId: number): string | null => {
    if (!lastSplit.has(securityId)) {
      const a = (splitAfter.get(securityId) as { d: string | null }).d;
      const b = (splitTxn.get(securityId) as { d: string | null }).d;
      const latest = [a, b].filter((d): d is string => d != null).sort().pop() ?? null;
      lastSplit.set(securityId, latest);
    }
    return lastSplit.get(securityId) ?? null;
  };

  const counts = emptyCounts();
  const repairByMonth: Record<string, number> = {};
  const items: TwsPriceRepairItem[] = [];

  for (const row of rows) {
    let reason: TwsPriceRowReason;
    let newPrice: number | null = null;
    if (row.date >= today) reason = "today_or_later";
    else if (row.currency !== "USD") reason = "not_usd";
    else {
      const own = barClose.get(row.security_id, row.date) as { close: number } | undefined;
      const prevDate = previousTradingDay(row.date);
      const prev = barClose.get(row.security_id, prevDate) as { close: number } | undefined;
      const split = latestSplitDate(row.security_id);
      if (!own) reason = "no_own_bar";
      else if (!prev) reason = "no_previous_bar";
      else if (Math.abs(row.close_price - own.close) < SAME_CLOSE_TOLERANCE) reason = "matches_own_close";
      else if (Math.abs(row.close_price - prev.close) < SAME_CLOSE_TOLERANCE) {
        if (split != null && split > row.date) reason = "split_after_date";
        else {
          reason = "repair";
          newPrice = own.close;
        }
      } else if (Math.abs(row.close_price / prev.close - 1) < 5e-4) reason = "near_previous_close";
      else reason = "other_value";
    }
    counts[reason]++;
    if (reason === "repair" && newPrice != null) {
      items.push({
        priceId: row.id,
        securityId: row.security_id,
        date: row.date,
        oldPrice: row.close_price,
        newPrice,
      });
      const month = row.date.slice(0, 7);
      repairByMonth[month] = (repairByMonth[month] ?? 0) + 1;
    }
  }
  return { today, scanned: rows.length, counts, repairByMonth, items };
}

/**
 * Writes the planned prices in one transaction. Each update re-checks that the
 * row is still the 'tws' row with the planned old price, so a sync that ran
 * between plan and apply is never overwritten.
 */
export function applyTwsPriceSessionLagRepair(
  db: Database.Database,
  plan: TwsPriceSessionLagPlan,
): { updated: number; skippedChanged: number } {
  const update = db.prepare(
    `UPDATE prices SET close_price = @newPrice
      WHERE id = @priceId AND source = 'tws' AND ABS(close_price - @oldPrice) < 1e-9`,
  );
  return db.transaction(() => {
    let updated = 0;
    let skippedChanged = 0;
    for (const item of plan.items) {
      const res = update.run(item);
      if (res.changes === 1) updated++;
      else skippedChanged++;
    }
    return { updated, skippedChanged };
  })();
}

/** Counts only: no symbols, prices or amounts (the output may be pasted into a public place). */
export function formatTwsPriceSessionLagReport(
  plan: TwsPriceSessionLagPlan,
  opts: { list?: boolean } = {},
): string[] {
  const lines = [
    `today (Eastern): ${plan.today}`,
    `tws price rows scanned: ${plan.scanned}`,
    ...Object.entries(plan.counts).map(([reason, n]) => `  ${reason}: ${n}`),
    "repair candidates by month:",
    ...Object.keys(plan.repairByMonth)
      .sort()
      .map((m) => `  ${m}: ${plan.repairByMonth[m]}`),
  ];
  if (opts.list) lines.push(`repair price ids: ${plan.items.map((i) => i.priceId).join(",")}`);
  return lines;
}
