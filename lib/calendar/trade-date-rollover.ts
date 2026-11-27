/**
 * IBKR books a US-stock fill at 20:00 Eastern or later, or on a day the market
 * is closed, to the NEXT trading day. This is the pure rule; callers check the
 * scope (US stock, Eastern clock) first.
 */

import { isMarketClosed, nextTradingDay, nyseClosuresCover } from "@/lib/calendar/market-holidays";

/** HH:MM, Eastern. A fill at or after this time belongs to the next trading day. */
export const TRADE_DATE_ROLLOVER_ET = "20:00";

const STAMP_RE = /^(\d{4}-\d{2}-\d{2})(?:, | )(\d{2}:\d{2}:\d{2})$/;

/** Reads "YYYY-MM-DD, HH:MM:SS" or "YYYY-MM-DD HH:MM:SS"; null otherwise. */
export function parseExecutionStamp(clockStamp: string): { date: string; time: string } | null {
  const m = STAMP_RE.exec(clockStamp.trim());
  if (!m) return null;
  const [, date, time] = m;
  const [y, mo, dd] = date.split("-").map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, dd, 12));
  // A calendar-impossible date (2026-02-30) rolls over; compare the parts.
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== dd) return null;
  const [h, mi, se] = time.split(":").map(Number);
  if (h > 23 || mi > 59 || se > 59) return null;
  return { date, time };
}

export function tradeDateOfExecution(
  clockStamp: string,
): { tradeDate: string; rolled: boolean } | { refused: "unreadable" | "calendar_not_covered" } {
  const parsed = parseExecutionStamp(clockStamp);
  if (!parsed) return { refused: "unreadable" };
  const { date, time } = parsed;
  // Compare HH:MM of the stamp with the rollover time.
  const rollsByClock = time.slice(0, 5) >= TRADE_DATE_ROLLOVER_ET;
  // A weekday stamp before 20:00 proves the day traded, whatever its year.
  if (!rollsByClock && !isMarketClosed(date)) return { tradeDate: date, rolled: false };
  const tradeDate = nextTradingDay(date);
  if (!nyseClosuresCover(date, tradeDate)) return { refused: "calendar_not_covered" };
  return { tradeDate, rolled: tradeDate !== date };
}
