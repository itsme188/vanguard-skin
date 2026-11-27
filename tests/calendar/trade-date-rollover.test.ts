import { describe, expect, it } from "vitest";
import {
  TRADE_DATE_ROLLOVER_ET,
  parseExecutionStamp,
  tradeDateOfExecution,
} from "@/lib/calendar/trade-date-rollover";
import { nyseClosuresCover, isMarketHoliday, NYSE_FULL_CLOSURES } from "@/lib/calendar/market-holidays";

describe("tradeDateOfExecution", () => {
  it("rolls at 20:00 Eastern", () => expect(TRADE_DATE_ROLLOVER_ET).toBe("20:00"));

  it.each([
    ["2026-12-07, 22:30:00", "2026-12-08"], // Mon evening
    ["2026-12-07, 19:59:59", "2026-12-07"],
    ["2026-12-07, 20:00:00", "2026-12-08"], // boundary rolls
    ["2026-12-07 04:15:00", "2026-12-07"], // space form
    ["2026-12-06, 18:30:00", "2026-12-07"], // Sunday early window
    ["2026-11-30, 21:30:00", "2026-12-01"], // month crossing
    ["2026-11-25, 22:00:00", "2026-11-27"], // eve of Thanksgiving
    ["2026-12-04, 20:15:00", "2026-12-07"], // Friday evening
    ["2026-12-31, 21:30:00", "2027-01-04"], // year end
    ["2024-07-03, 21:00:00", "2024-07-05"], // needs the added 2024 closures
    ["2025-01-08, 21:00:00", "2025-01-10"], // National Day of Mourning
    ["2023-06-01, 10:00:00", "2023-06-01"], // weekday before 20:00: no cover needed
    ["2025-01-09, 10:00:00", "2025-01-10"], // closed day (day of mourning) rolls
  ])("%s -> %s", (stamp, want) =>
    expect(tradeDateOfExecution(stamp)).toEqual({ tradeDate: want, rolled: want !== stamp.slice(0, 10) }));

  it("refuses an unreadable stamp", () =>
    expect(tradeDateOfExecution("12/07/2026")).toEqual({ refused: "unreadable" }));

  it("refuses impossible dates and times as unreadable", () => {
    expect(tradeDateOfExecution("2026-02-30, 10:00:00")).toEqual({ refused: "unreadable" });
    expect(tradeDateOfExecution("2026-12-07, 24:00:00")).toEqual({ refused: "unreadable" });
  });

  it("refuses a closed day in an uncovered year", () =>
    expect(tradeDateOfExecution("2023-06-03, 10:00:00")).toEqual({ refused: "calendar_not_covered" }));

  it("refuses outside the covered years when a roll is needed", () => {
    expect(tradeDateOfExecution("2027-12-31, 21:00:00")).toEqual({ refused: "calendar_not_covered" });
    expect(tradeDateOfExecution("2023-12-29, 21:00:00")).toEqual({ refused: "calendar_not_covered" });
  });

  it("checks the whole interval", () => {
    expect(nyseClosuresCover("2024-01-02", "2027-12-31")).toBe(true);
    expect(nyseClosuresCover("2027-12-31", "2028-01-03")).toBe(false);
  });
});

describe("parseExecutionStamp", () => {
  it("reads both forms and rejects others", () => {
    expect(parseExecutionStamp("2026-12-07, 04:15:00")).toEqual({ date: "2026-12-07", time: "04:15:00" });
    expect(parseExecutionStamp("2026-12-07 04:15:00")).toEqual({ date: "2026-12-07", time: "04:15:00" });
    expect(parseExecutionStamp("2026-12-07")).toBeNull();
  });
});

describe("2024-2025 closures", () => {
  it("lists the published days", () => {
    for (const d of ["2024-03-29", "2024-06-19", "2025-01-09", "2025-04-18", "2025-11-27"]) {
      expect(isMarketHoliday(d)).toBe(true);
    }
    expect(isMarketHoliday("2024-07-03")).toBe(false); // early close, open
  });
});

describe("closure list completeness", () => {
  it("every covered year lists at least 9 full closures", () => {
    for (let y = 2024; y <= 2027; y++) {
      expect(NYSE_FULL_CLOSURES.filter((d) => d.startsWith(`${y}-`)).length).toBeGreaterThanOrEqual(9);
    }
  });
});
