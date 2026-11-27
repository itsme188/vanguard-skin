/**
 * Owner-facing words for a live write that stored nothing dated
 * (`liveWriteSkipReason`, lib/calendar/live-write-gate.ts). Import-free apart
 * from a type, so client components can read it.
 *
 * The `market_closed` strings are the 2026-10-26 wording, byte-identical
 * (pinned in tests/calendar/live-write-gate.test.ts).
 */

import type { LiveWriteSkipReason } from "@/lib/calendar/live-write-gate";

/**
 * Where the message is shown: the TWS sync, the streaming Save (its words
 * also serve the manual Prices refresh and the sync's Step 3 log, which store
 * prices only), the Web API refresh.
 */
export type LiveWriteSkipSurface = "sync" | "save" | "webapi";

const OVERNIGHT_NOTE = "(overnight trades count toward the next trade date)";

export function isLiveWriteSkipReason(value: unknown): value is LiveWriteSkipReason {
  return value === "market_closed" || value === "after_trade_date_rollover";
}

export function liveWriteSkipMessage(
  reason: LiveWriteSkipReason,
  where: LiveWriteSkipSurface,
  asOfDate: string,
): string {
  if (reason === "market_closed") {
    switch (where) {
      case "sync":
        return "Market closed today: positions read, nothing dated today stored";
      case "save":
        return "Market closed today: nothing dated today stored";
      case "webapi":
        return `IBKR Web API refresh: market closed on ${asOfDate}; positions read, nothing dated that day stored`;
    }
  }
  switch (where) {
    case "sync":
      return `After 8 PM Eastern: positions read, nothing dated today stored ${OVERNIGHT_NOTE}`;
    case "save":
      return `After 8 PM Eastern: nothing dated today stored ${OVERNIGHT_NOTE}`;
    case "webapi":
      return `IBKR Web API refresh: after 8 PM Eastern on ${asOfDate}; positions read, nothing dated that day stored`;
  }
}
