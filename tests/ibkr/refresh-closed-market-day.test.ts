/**
 * DECISIONS 2026-10-26 item 1: writeIbkrHoldings (the one writer behind the
 * Web API timer, the manual POST /api/tws/auto-refresh fallback and
 * scripts/ibkr-refresh-holdings.ts) writes no holdings, price, live-snapshot
 * or ledger FX row dated on a closed market day. Security metadata still
 * updates. Synthetic figures only.
 *
 * Plan 2026-11-27 (D6/D7) adds the second reason: after 20:00 Eastern on a
 * trading day nothing is dated that day either, re-checked before the write.
 */
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { writeIbkrHoldings } from "@/lib/ibkr/refresh";
import type { MappedPosition } from "@/lib/ibkr/map-positions";

// The price writers date a price by the session it describes (2026-12-09,
// lib/ibkr/quote-dating.ts), so a test about something else pins a clock
// inside the regular session; the as-of date still sets the day.
const MIDSESSION = () => new Date("2026-06-08T16:00:00Z");

let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  runMigrations(db);
});

function stock(symbol: string, conid: number, currency = "USD"): MappedPosition {
  return {
    symbol,
    securityType: "Stock",
    assetClass: "STK",
    conid,
    quantity: 10,
    avgCost: 20,
    costBasis: 200,
    mktPrice: 25,
    mktValue: 250,
    currency,
  };
}

const SNAPSHOT = {
  accountCode: "U1",
  netLiq: 1000,
  cash: 100,
  positions: [stock("ZZA", 4101), stock("ZZK", 4102, "KRW")],
  fxRates: { KRW: 0.001 },
};

function count(sql: string): number {
  return (db.prepare(sql).get() as { c: number }).c;
}

describe("writeIbkrHoldings on a closed market day", () => {
  it.each([
    ["Saturday", "2026-03-14"],
    ["a full-closure holiday", "2026-07-03"],
  ])("writes no dated row on %s but still updates security metadata", (_label, day) => {
    const res = writeIbkrHoldings(db, SNAPSHOT, { asOfDate: day, clock: MIDSESSION });

    expect(res.skippedReason).toBe("market_closed");
    expect(res.positionsWritten).toBe(0);
    expect(res.pricesWritten).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM holdings")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM prices")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM monthly_snapshots WHERE source = 'tws'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM fx_rates WHERE source = 'ibkr_ledger'")).toBe(0);
    expect(
      db.prepare("SELECT symbol, ib_con_id FROM securities WHERE symbol IN ('ZZA','ZZK') ORDER BY symbol").all(),
    ).toEqual([
      { symbol: "ZZA", ib_con_id: 4101 },
      { symbol: "ZZK", ib_con_id: 4102 },
    ]);
  });

  it("writes holdings, prices, the snapshot and the FX rate on a trading day", () => {
    const day = "2026-03-13";
    const res = writeIbkrHoldings(db, SNAPSHOT, { asOfDate: day, clock: MIDSESSION });

    expect(res.skippedReason).toBeNull();
    expect(res.positionsWritten).toBe(2);
    expect(res.pricesWritten).toBe(2);
    expect(count(`SELECT COUNT(*) AS c FROM holdings WHERE as_of_date = '${day}'`)).toBe(2);
    expect(count(`SELECT COUNT(*) AS c FROM prices WHERE date = '${day}'`)).toBe(2);
    expect(count(`SELECT COUNT(*) AS c FROM monthly_snapshots WHERE month_end_date = '${day}' AND source = 'tws'`)).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM fx_rates WHERE source = 'ibkr_ledger'")).toBe(1);
  });
});

// ── After the 20:00 Eastern trade-date rollover (plan 2026-11-27, D6/D7) ──
// Mon 2026-12-07 is a trading day; 21:30 EST is after the rollover.
const ROLL_DAY = "2026-12-07";
const AT_2130 = new Date("2026-12-08T02:30:00Z");
const AT_1959 = new Date("2026-12-08T00:59:00Z");
const AT_2001 = new Date("2026-12-08T01:01:00Z");
const AT_1500 = new Date("2026-12-07T20:00:00Z");

function clockSeq(...instants: Date[]): () => Date {
  let i = 0;
  return () => instants[Math.min(i++, instants.length - 1)];
}

describe("writeIbkrHoldings after the trade-date rollover", () => {
  let before: unknown[];

  beforeEach(() => {
    // A statement-sourced holdings row and a ledger FX row already dated the day.
    const acct = (db.prepare("SELECT id FROM accounts WHERE name = 'IBKR'").get() as { id: number }).id;
    const secId = db
      .prepare("INSERT INTO securities (symbol, security_type, ib_con_id) VALUES ('ZZA', 'Stock', 4101)")
      .run().lastInsertRowid as number;
    db.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key) VALUES (?, ?, 7, 140, ?, ?)",
    ).run(acct, secId, ROLL_DAY, `ibkr:pos:${secId}:${ROLL_DAY}`);
    db.prepare("INSERT INTO fx_rates (currency, usd_per_unit, as_of, source) VALUES ('KRW', 0.0009, ?, 'ibkr_ledger')").run(
      ROLL_DAY,
    );
    before = rows();
  });

  function rows(): unknown[] {
    return [
      db.prepare("SELECT * FROM holdings ORDER BY id").all(),
      db.prepare("SELECT * FROM fx_rates ORDER BY currency").all(),
    ];
  }

  it("at 21:30 writes no dated row, leaves the existing rows byte-identical and still updates metadata", () => {
    const res = writeIbkrHoldings(db, SNAPSHOT, { clock: () => AT_2130 });

    expect(res.skippedReason).toBe("after_trade_date_rollover");
    expect(res.asOfDate).toBe(ROLL_DAY);
    expect(res.positionsWritten).toBe(0);
    expect(res.pricesWritten).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE source_key LIKE 'tws-%'")).toBe(0);
    expect(count(`SELECT COUNT(*) AS c FROM prices WHERE date = '${ROLL_DAY}'`)).toBe(0);
    expect(count(`SELECT COUNT(*) AS c FROM monthly_snapshots WHERE month_end_date = '${ROLL_DAY}'`)).toBe(0);
    expect(rows()).toEqual(before);
    expect(
      db.prepare("SELECT symbol, ib_con_id FROM securities WHERE symbol IN ('ZZA','ZZK') ORDER BY symbol").all(),
    ).toEqual([
      { symbol: "ZZA", ib_con_id: 4101 },
      { symbol: "ZZK", ib_con_id: 4102 },
    ]);
  });

  it("at 15:00 writes holdings, prices, the snapshot and the FX rate as before", () => {
    const res = writeIbkrHoldings(db, SNAPSHOT, { clock: () => AT_1500 });

    expect(res.skippedReason).toBeNull();
    expect(res.positionsWritten).toBe(2);
    expect(res.pricesWritten).toBe(2);
    expect(count(`SELECT COUNT(*) AS c FROM holdings WHERE as_of_date = '${ROLL_DAY}' AND source_key LIKE 'tws-%'`)).toBe(2);
    expect(count(`SELECT COUNT(*) AS c FROM prices WHERE date = '${ROLL_DAY}'`)).toBe(2);
    expect(count(`SELECT COUNT(*) AS c FROM monthly_snapshots WHERE month_end_date = '${ROLL_DAY}' AND source = 'tws'`)).toBe(1);
    expect(db.prepare("SELECT usd_per_unit FROM fx_rates WHERE currency = 'KRW'").get()).toEqual({ usd_per_unit: 0.001 });
  });

  it("re-checks right before the write: 19:59 at the start, 20:01 at the write stores nothing dated", () => {
    const res = writeIbkrHoldings(db, SNAPSHOT, { clock: clockSeq(AT_1959, AT_2001) });

    expect(res.skippedReason).toBe("after_trade_date_rollover");
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE source_key LIKE 'tws-%'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM prices")).toBe(0);
    expect(count(`SELECT COUNT(*) AS c FROM monthly_snapshots WHERE month_end_date = '${ROLL_DAY}'`)).toBe(0);
    expect(rows()).toEqual(before);
  });

  it("an explicit past asOfDate is never skipped by the rollover rule", () => {
    const res = writeIbkrHoldings(db, SNAPSHOT, { asOfDate: "2026-12-04", clock: () => AT_2130 });
    expect(res.skippedReason).toBeNull();
    expect(res.positionsWritten).toBe(2);
  });
});
