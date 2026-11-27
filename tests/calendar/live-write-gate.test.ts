/**
 * The evening live-write gate (plan 2026-11-27, D6/D7). From 20:00 Eastern on
 * a trading day IBKR books new fills to the NEXT trade date, so no live writer
 * dates a row "today" after that time. A closed market day keeps its own
 * reason, byte-identical to the 2026-10-26 rule.
 */
import { describe, it, expect } from "vitest";
import { liveWriteSkipReason } from "@/lib/calendar/live-write-gate";
import { liveWriteSkipMessage, isLiveWriteSkipReason } from "@/lib/ui/live-write-skip-message";

// Mon 2026-12-07 21:30 EST (UTC-5).
const MON_2130 = new Date("2026-12-08T02:30:00Z");
// Mon 2026-12-07 19:59 EST.
const MON_1959 = new Date("2026-12-08T00:59:00Z");
// Mon 2026-12-07 20:00 EST.
const MON_2000 = new Date("2026-12-08T01:00:00Z");
// Sat 2026-12-05 12:00 EST.
const SAT_NOON = new Date("2026-12-05T17:00:00Z");
// Sun 2026-12-06 18:30 EST.
const SUN_1830 = new Date("2026-12-06T23:30:00Z");

describe("liveWriteSkipReason", () => {
  it("gives the rollover reason at 21:30 on the trading day itself", () => {
    expect(liveWriteSkipReason("2026-12-07", MON_2130)).toBe("after_trade_date_rollover");
  });

  it("gives null at 19:59", () => {
    expect(liveWriteSkipReason("2026-12-07", MON_1959)).toBeNull();
  });

  it("gives the rollover reason at exactly 20:00", () => {
    expect(liveWriteSkipReason("2026-12-07", MON_2000)).toBe("after_trade_date_rollover");
  });

  it("never skips an explicit past trading day by the rollover rule (Review Focus 5)", () => {
    expect(liveWriteSkipReason("2026-12-04", MON_2130)).toBeNull();
  });

  it("gives market_closed on a Saturday", () => {
    expect(liveWriteSkipReason("2026-12-05", SAT_NOON)).toBe("market_closed");
  });

  it("gives market_closed on Sunday evening, even though overnight trading has opened", () => {
    expect(liveWriteSkipReason("2026-12-06", SUN_1830)).toBe("market_closed");
  });
});

describe("liveWriteSkipMessage", () => {
  it("keeps the market_closed strings byte-identical", () => {
    expect(liveWriteSkipMessage("market_closed", "sync", "2026-12-05")).toBe(
      "Market closed today: positions read, nothing dated today stored",
    );
    expect(liveWriteSkipMessage("market_closed", "save", "2026-12-05")).toBe(
      "Market closed today: nothing dated today stored",
    );
    expect(liveWriteSkipMessage("market_closed", "webapi", "2026-12-05")).toBe(
      "IBKR Web API refresh: market closed on 2026-12-05; positions read, nothing dated that day stored",
    );
  });

  it("words the rollover skip for each surface", () => {
    expect(liveWriteSkipMessage("after_trade_date_rollover", "sync", "2026-12-07")).toBe(
      "After 8 PM Eastern: positions read, nothing dated today stored (overnight trades count toward the next trade date)",
    );
    expect(liveWriteSkipMessage("after_trade_date_rollover", "save", "2026-12-07")).toBe(
      "After 8 PM Eastern: nothing dated today stored (overnight trades count toward the next trade date)",
    );
    expect(liveWriteSkipMessage("after_trade_date_rollover", "webapi", "2026-12-07")).toBe(
      "IBKR Web API refresh: after 8 PM Eastern on 2026-12-07; positions read, nothing dated that day stored",
    );
  });

  it("recognises only the two reasons", () => {
    expect(isLiveWriteSkipReason("market_closed")).toBe(true);
    expect(isLiveWriteSkipReason("after_trade_date_rollover")).toBe(true);
    expect(isLiveWriteSkipReason("before_window")).toBe(false);
    expect(isLiveWriteSkipReason(null)).toBe(false);
    expect(isLiveWriteSkipReason(undefined)).toBe(false);
  });
});
