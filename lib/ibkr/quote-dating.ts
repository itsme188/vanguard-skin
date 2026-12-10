/**
 * Which date an IBKR Web API price describes (2026-12-09).
 *
 * The same class as the TWS rule in `datedSnapshotPrices`
 * (lib/tws/snapshot.ts, 2026-12-08): a price is stored under the session it
 * describes, never simply under today.
 *
 * Field 31 (last price) carries a marker (lib/ibkr/market-data.ts):
 *   - no marker: a trade. It is today's price only inside today's regular
 *     session (09:30 to the day's close, early closes included). Outside it,
 *     it is a pre-market or after-hours print and is never stored (the
 *     2026-08-06 after-hours poisoning).
 *   - "C": IBKR's prior close; the contract has not traded this session (an
 *     untraded option or bond, or any name before the open). Before the open
 *     and during the session that is the previous trading day's close, and
 *     it is stored under that day. After the close it is not stored: this
 *     marker's roll time was never checked against bars for the Web API, and
 *     a skipped row is honest where a misdated one is not. The next run
 *     before or during the next session stores the close under its own day.
 *   - "H": halted. The price may come from an earlier session; not stored.
 *
 * A foreign listing keeps the old rule (stamped today), as in the TWS rule:
 * its exchange runs on its own clock.
 *
 * Pure: the caller passes the Eastern day and clock time.
 */

import { previousTradingDay } from "@/lib/calendar/market-holidays";
import { inRegularSessionET, REGULAR_SESSION_OPEN_ET } from "@/lib/calendar/market-session";
import type { LastPriceMarker } from "./market-data";

export interface DatedWebApiPrice {
  date: string;
  price: number;
}

export interface WebApiDatingContext {
  /** The Eastern day the run is for (the as-of date). */
  today: string;
  /** Eastern wall-clock time, "HH:MM". */
  nowEt: string;
  /** A US-dollar listing (every option counts as one). */
  usdListing: boolean;
}

export function datedWebApiLastPrice(
  quote: { last: number | null; lastMarker?: LastPriceMarker },
  ctx: WebApiDatingContext,
): DatedWebApiPrice[] {
  const price = quote.last;
  if (price == null || !(price > 0)) return [];
  if (!ctx.usdListing) return [{ date: ctx.today, price }];

  const marker = quote.lastMarker ?? null;
  const inSession = inRegularSessionET(ctx.today, ctx.nowEt);
  if (marker === null) return inSession ? [{ date: ctx.today, price }] : [];
  if (marker === "C") {
    const beforeOpen = ctx.nowEt < REGULAR_SESSION_OPEN_ET;
    return inSession || beforeOpen ? [{ date: previousTradingDay(ctx.today), price }] : [];
  }
  return []; // "H"
}

/**
 * Whether a broker position mark is today's price: inside today's regular
 * session for a US-dollar listing; always for a foreign listing. The same
 * rule as the TWS positions sync (`marksAreToday`, lib/tws/positions.ts).
 */
export function webApiMarkIsToday(ctx: WebApiDatingContext): boolean {
  return !ctx.usdListing || inRegularSessionET(ctx.today, ctx.nowEt);
}
