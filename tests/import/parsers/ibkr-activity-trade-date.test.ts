import { describe, expect, it } from "vitest";
import { parseIbkrActivity } from "@/lib/import/parsers/ibkr-activity";
import {
  ibkrExecutionTimeNote,
  readIbkrExecutionTime,
  readIbkrTradeDirection,
} from "@/lib/import/ibkr-trade-direction";

// Synthetic statement: symbol TEST, placeholder account, small round figures.
const TRADES_HEADER =
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Account,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Realized P/L,MTM P/L,Code";
const CA_HEADER =
  "Corporate Actions,Header,Asset Category,Currency,Account,Report Date,Date/Time,Description,Quantity,Proceeds,Value,Realized P/L,Code";

function statement(lines: string[], whenGenerated = "2026-12-31, 10:00:00 EST"): string {
  return [
    "Statement,Header,Field Name,Field Value",
    "Statement,Data,BrokerName,Interactive Brokers LLC",
    "Statement,Data,Title,Activity Statement",
    'Statement,Data,Period,"December 1, 2026 - December 31, 2026"',
    ...(whenGenerated ? [`Statement,Data,WhenGenerated,"${whenGenerated}"`] : []),
    ...lines,
  ].join("\n");
}

function stockRow(stamp: string, opts: { currency?: string; code?: string; qty?: number } = {}): string {
  const qty = opts.qty ?? 10;
  return `Trades,Data,Order,Stocks,${opts.currency ?? "USD"},U0000000,TEST,"${stamp}",${qty},100,100,${-qty * 100},-1,${qty * 100},0,0,${opts.code ?? "O"}`;
}

function optionRow(stamp: string): string {
  return `Trades,Data,Order,Equity and Index Options,USD,U0000000,TEST 18DEC26 100 C,"${stamp}",1,2,2,-200,-1,200,0,0,O`;
}

function parse(lines: string[], whenGenerated?: string) {
  return parseIbkrActivity(
    whenGenerated === undefined ? statement(lines) : statement(lines, whenGenerated),
    "test-activity.csv",
  );
}

describe("execution-time note helpers", () => {
  it("writes and reads the execution-time line", () => {
    const note = ibkrExecutionTimeNote("2026-12-07, 22:30:00");
    expect(note).toBe("IBKR execution time: 2026-12-07 22:30:00");
    expect(readIbkrExecutionTime(note)).toBe("2026-12-07 22:30:00");
  });

  it("returns undefined for an unreadable stamp", () => {
    expect(ibkrExecutionTimeNote("2026-12-07")).toBeUndefined();
    expect(ibkrExecutionTimeNote("garbage")).toBeUndefined();
  });

  it("falls back to the direction note's time, and to null", () => {
    const legacy = 'IBKR trade direction: {"open":true,"close":false,"time":"2026-12-07 15:00:00"}';
    expect(readIbkrExecutionTime(legacy)).toBe("2026-12-07 15:00:00");
    expect(readIbkrExecutionTime('IBKR trade direction: {"open":true,"close":false,"time":""}')).toBeNull();
    expect(readIbkrExecutionTime(null)).toBeNull();
    expect(readIbkrExecutionTime("some other note")).toBeNull();
  });
});

describe("IBKR Trades: trade date versus clock date", () => {
  it("dates an evening USD stock fill on the next trading day and keeps the clock date in the key", () => {
    const r = parse([TRADES_HEADER, stockRow("2026-12-07, 22:30:00")]);
    const tx = r.transactions[0];
    expect(tx.tradeDate).toBe("2026-12-08");
    expect(tx.sourceKey.startsWith("ibkr:trade:2026-12-07:TEST:")).toBe(true);
    expect(readIbkrExecutionTime(tx.notes)).toBe("2026-12-07 22:30:00");
    // The direction note still sits on its own line.
    expect(readIbkrTradeDirection(tx.notes)).toEqual({ open: true, close: false, time: "2026-12-07 22:30:00" });
    expect(tx.notes?.split("\n")).toHaveLength(2);
    expect(r.warnings.filter((w) => w.includes("not rolled"))).toEqual([]);
  });

  it("writes the execution-time line on a row with an empty Code column", () => {
    const tx = parse([TRADES_HEADER, stockRow("2026-12-07, 10:15:00", { code: "" })]).transactions[0];
    expect(tx.notes).toBe("IBKR execution time: 2026-12-07 10:15:00");
    expect(readIbkrExecutionTime(tx.notes)).toBe("2026-12-07 10:15:00");
    expect(readIbkrTradeDirection(tx.notes)).toBeNull();
  });

  it("rolls a month-end evening fill into the next month", () => {
    const tx = parse([TRADES_HEADER, stockRow("2026-11-30, 21:30:00")]).transactions[0];
    expect(tx.tradeDate).toBe("2026-12-01");
    expect(tx.sourceKey.startsWith("ibkr:trade:2026-11-30:TEST:")).toBe(true);
  });

  it("keeps a regular-session fill on its own date", () => {
    const tx = parse([TRADES_HEADER, stockRow("2026-12-07, 15:59:00")]).transactions[0];
    expect(tx.tradeDate).toBe("2026-12-07");
  });

  it("keeps a foreign-currency stock and an option on the clock date, each with a warning", () => {
    const r = parse([
      TRADES_HEADER,
      stockRow("2026-12-07, 21:00:00", { currency: "JPY" }),
      optionRow("2026-12-07, 21:00:00"),
    ]);
    expect(r.transactions).toHaveLength(2);
    for (const tx of r.transactions) expect(tx.tradeDate).toBe("2026-12-07");
    const notRolled = r.warnings.filter((w) => w.includes("not rolled"));
    expect(notRolled).toHaveLength(2);
    expect(notRolled.some((w) => w.includes("JPY"))).toBe(true);
    expect(notRolled.some((w) => w.includes("Equity and Index Options"))).toBe(true);
    // Every Trades row carries the execution time, options included.
    for (const tx of r.transactions) expect(readIbkrExecutionTime(tx.notes)).toBe("2026-12-07 21:00:00");
  });

  it("keeps the clock date when the statement time zone is not Eastern, naming the zone", () => {
    const r = parse([TRADES_HEADER, stockRow("2026-12-07, 21:00:00")], "2026-12-31, 10:00:00 JST");
    expect(r.transactions[0].tradeDate).toBe("2026-12-07");
    const notRolled = r.warnings.filter((w) => w.includes("not rolled"));
    expect(notRolled).toHaveLength(1);
    expect(notRolled[0]).toContain("JST");
  });

  it("keeps the clock date when the statement has no WhenGenerated line", () => {
    const r = parse([TRADES_HEADER, stockRow("2026-12-07, 21:00:00")], "");
    expect(r.transactions[0].tradeDate).toBe("2026-12-07");
    expect(r.warnings.filter((w) => w.includes("not rolled"))).toHaveLength(1);
  });

  it("a Forex row stamped in the evening keeps its clock date with no per-row warning (review M5)", () => {
    // A currency conversion's trade date never followed the 20:00 stock rule;
    // with 23x5 trading, evening conversions are routine.
    const forex = (stamp: string) =>
      `Trades,Data,Order,Forex,JPY,U0000000,USD.JPY,"${stamp}",-1000,150,150,150000,-2,0,0,0,`;
    const r = parse([TRADES_HEADER, forex("2026-12-07, 21:00:00"), forex("2026-12-05, 10:00:00")]);
    expect(r.warnings.filter((w) => w.includes("not rolled"))).toEqual([]);
    for (const tx of r.transactions) expect(["2026-12-07", "2026-12-05"]).toContain(tx.tradeDate);
    expect(r.transactions.map((tx) => tx.tradeDate).sort()).toEqual(["2026-12-05", "2026-12-07"]);
  });

  it("does not warn about an out-of-scope row stamped in the regular session", () => {
    const r = parse([TRADES_HEADER, stockRow("2026-12-07, 11:00:00", { currency: "JPY" })]);
    expect(r.warnings.filter((w) => w.includes("not rolled"))).toEqual([]);
  });

  it("leaves a Corporate Actions split on its stamp date", () => {
    const r = parse([
      CA_HEADER,
      'Corporate Actions,Data,Stocks,USD,U0000000,2026-12-08,"2026-12-07, 20:25:00","TEST(US0000000001) Split 2 for 1 (TEST, FAKE TEST CORP, US0000000001)",10,0,0,0,',
    ]);
    expect(r.corporateActions).toHaveLength(1);
    expect(r.corporateActions[0].effectiveDate).toBe("2026-12-07");
  });

  it("keeps the clock date past the holiday calendar's coverage and says so", () => {
    const r = parse([TRADES_HEADER, stockRow("2028-01-03, 21:00:00")]);
    expect(r.transactions[0].tradeDate).toBe("2028-01-03");
    expect(r.transactions[0].sourceKey.startsWith("ibkr:trade:2028-01-03:TEST:")).toBe(true);
    expect(r.warnings.some((w) => w.includes("NYSE holiday calendar"))).toBe(true);
  });
});
