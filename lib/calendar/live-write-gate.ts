/**
 * The one rule for when a live writer may store a row dated "today"
 * (plan 2026-11-27, D6/D7; extends DECISIONS 2026-10-26 item 1).
 *
 * - `market_closed`: the as-of day is a weekend or a full NYSE closure. A
 *   closed-day tick is not a close.
 * - `after_trade_date_rollover`: the as-of day is today (Eastern) and the
 *   Eastern clock is at or past `TRADE_DATE_ROLLOVER_ET`. From then on IBKR
 *   books new fills to the NEXT trade date, so a holdings, price or account
 *   row dated today would mix the next session's fills into today. Rows are
 *   never dated tomorrow either (2026-10-09 rule), so nothing dated is stored.
 *
 * A caller passing an explicit past as-of day is never skipped by the
 * rollover rule. Each writer calls this at its start and again right before
 * its write transaction, so a request that crosses 20:00 stores nothing dated.
 * Security metadata and the `security_quotes` cache are not dated closes and
 * still update.
 */

import { todayET, nowET } from "@/lib/calendar/date-utils";
import { isMarketClosed } from "@/lib/calendar/market-holidays";
import { TRADE_DATE_ROLLOVER_ET } from "@/lib/calendar/trade-date-rollover";

export type LiveWriteSkipReason = "market_closed" | "after_trade_date_rollover";

export function liveWriteSkipReason(asOfDate: string, now: Date): LiveWriteSkipReason | null {
  if (isMarketClosed(asOfDate)) return "market_closed";
  // nowET is zero-padded HH:MM on a 24-hour clock, so a string compare is exact.
  if (asOfDate === todayET(now) && nowET(now) >= TRADE_DATE_ROLLOVER_ET) return "after_trade_date_rollover";
  return null;
}
