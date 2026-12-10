/**
 * DECISIONS 2026-10-26 item 1: the TWS sync writes no price, holdings or
 * live-snapshot row dated on a day the market is closed (weekend or full NYSE
 * holiday), the same rule the IBKR Web API quote path and the snapshot-price
 * step already follow. Security metadata may still update.
 *
 * Covers both TWS-path writers of a dated close that had no guard:
 *   - syncPortfolio (lib/tws/positions.ts): holdings, prices, monthly_snapshots
 *   - snapshotToDb  (lib/tws/streaming.ts): prices
 * plus the downstream promise: a closed-day sync cannot make the closed-equity
 * reconciler mint a tombstone or bump tax_input_generation.
 *
 * All figures are synthetic.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SecType } from "@stoqey/ib";
import { runMigrations } from "@/lib/db/migrate";
import { getTaxInputGeneration } from "@/lib/compute/tax-convention";
import { reconcileClosedEquityHoldings } from "@/lib/mutations/closed-equity";

const SATURDAY = "2026-03-14";
const SUNDAY = "2026-03-15";
const HOLIDAY = "2026-07-03"; // Independence Day observed (Friday)
const TRADING_DAY = "2026-03-13"; // Friday

function mockObservable<T>(value: T) {
  return {
    subscribe(observer: { next: (v: T) => void; error?: (e: Error) => void }) {
      const timer = setTimeout(() => observer.next(value), 5);
      return { unsubscribe: () => clearTimeout(timer) };
    },
  };
}

function makeAccountUpdate(
  positions: Array<{ symbol: string; conId: number; pos: number; avgCost: number; marketPrice: number }>,
  nlv: number,
  cash: number,
) {
  const portfolio = new Map<string, unknown[]>();
  portfolio.set(
    "U1234567",
    positions.map((p) => ({
      account: "U1234567",
      contract: {
        symbol: p.symbol,
        secType: SecType.STK,
        conId: p.conId,
        exchange: "SMART",
        currency: "USD",
        localSymbol: p.symbol,
      },
      pos: p.pos,
      avgCost: p.avgCost,
      marketPrice: p.marketPrice,
      marketValue: p.pos * p.marketPrice,
      unrealizedPNL: 0,
      realizedPNL: 0,
    })),
  );
  const summaryValues = new Map([
    ["NetLiquidation", new Map([["USD", { value: String(nlv), ingressTm: Date.now() }]])],
    ["TotalCashValue", new Map([["USD", { value: String(cash), ingressTm: Date.now() }]])],
  ]);
  return { all: { portfolio, value: new Map([["U1234567", summaryValues]]) } };
}

let mockApi: { getAccountUpdates: ReturnType<typeof vi.fn> } | null = null;
vi.mock("@/lib/tws/client", () => ({ getIbApi: () => mockApi }));

const TWO_POSITIONS = [
  { symbol: "ZZA", conId: 111, pos: 10, avgCost: 20, marketPrice: 25 },
  { symbol: "ZZB", conId: 222, pos: 5, avgCost: 40, marketPrice: 45 },
];

describe("syncPortfolio on a closed market day", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    mockApi = { getAccountUpdates: vi.fn() };
  });

  // 11:00 Eastern on the trading day (EDT from 2026-03-08): inside the
  // session, where a broker mark is stored under the day (2026-12-08 rule).
  const IN_SESSION = () => new Date("2026-03-13T15:00:00Z");
  async function sync(asOfDate: string, positions = TWO_POSITIONS) {
    mockApi!.getAccountUpdates.mockReturnValue(mockObservable(makeAccountUpdate(positions, 1000, 100)));
    const mod = await import("@/lib/tws/positions");
    return mod.syncPortfolio(db, { ibkrAccountCode: "U1234567", asOfDate, clock: IN_SESSION });
  }

  function ibkrId(): number {
    return (db.prepare("SELECT id FROM accounts WHERE name = 'IBKR'").get() as { id: number }).id;
  }
  function count(sql: string, ...params: unknown[]): number {
    return (db.prepare(sql).get(...params) as { c: number }).c;
  }

  it.each([
    ["Saturday", SATURDAY],
    ["Sunday", SUNDAY],
    ["a full-closure holiday", HOLIDAY],
  ])("writes no holdings, price or account snapshot row on %s", async (_label, day) => {
    const result = await sync(day);

    expect(result.skippedReason).toBe("market_closed");
    expect(result.positionsSynced).toBe(0);
    expect(result.pricesSaved).toBe(0);
    expect(result.snapshotInserted).toBe(false);
    expect(count("SELECT COUNT(*) AS c FROM holdings")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM prices")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM monthly_snapshots WHERE account_id = ?", ibkrId())).toBe(0);

    // Metadata still updates: the securities exist and carry their contract ids.
    const secs = db
      .prepare("SELECT symbol, ib_con_id FROM securities WHERE symbol IN ('ZZA','ZZB') ORDER BY symbol")
      .all();
    expect(secs).toEqual([
      { symbol: "ZZA", ib_con_id: 111 },
      { symbol: "ZZB", ib_con_id: 222 },
    ]);
  });

  it("writes holdings, prices and the account snapshot on a trading day", async () => {
    const result = await sync(TRADING_DAY);

    expect(result.skippedReason).toBeNull();
    expect(result.positionsSynced).toBe(2);
    expect(result.pricesSaved).toBe(2);
    expect(result.snapshotInserted).toBe(true);
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE as_of_date = ?", TRADING_DAY)).toBe(2);
    expect(count("SELECT COUNT(*) AS c FROM prices WHERE date = ?", TRADING_DAY)).toBe(2);
    expect(
      count(
        "SELECT COUNT(*) AS c FROM monthly_snapshots WHERE account_id = ? AND month_end_date = ? AND source = 'tws'",
        ibkrId(),
        TRADING_DAY,
      ),
    ).toBe(1);
  });

  it("a weekend sync after a trading-day sync leaves the reconciler and the tax generation untouched", async () => {
    await sync(TRADING_DAY);
    expect(reconcileClosedEquityHoldings(db)).toBe(0);
    const genBefore = getTaxInputGeneration(db);
    const holdingsBefore = db.prepare("SELECT * FROM holdings ORDER BY id").all();

    // Saturday: TWS reports only one of the two names (e.g. a partial
    // download). Nothing is dated Saturday, so nothing reads it as a close.
    const result = await sync(SATURDAY, [TWO_POSITIONS[0]]);
    expect(result.skippedReason).toBe("market_closed");
    expect(result.staleRowsRemoved).toBe(0);

    expect(reconcileClosedEquityHoldings(db)).toBe(0);
    expect(db.prepare("SELECT * FROM holdings ORDER BY id").all()).toEqual(holdingsBefore);
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE quantity = 0")).toBe(0);
    expect(getTaxInputGeneration(db)).toBe(genBefore);
  });
});

describe("snapshotToDb on a closed market day", () => {
  let db: Database.Database;

  beforeEach(async () => {
    const { stopStreaming, getQuoteCache } = await import("@/lib/tws/streaming");
    stopStreaming();
    getQuoteCache().clear();
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    const secId = db
      .prepare("INSERT INTO securities (symbol, security_type) VALUES ('ZZA', 'Stock')")
      .run().lastInsertRowid as number;
    getQuoteCache().set(secId, {
      securityId: secId,
      symbol: "ZZA",
      last: 25,
      bid: null,
      ask: null,
      close: null,
      change: null,
      changePercent: null,
      volume: null,
      timestamp: Date.now(),
    });
  });

  it.each([SATURDAY, SUNDAY, HOLIDAY])("writes no price row on %s", async (day) => {
    const { snapshotToDb } = await import("@/lib/tws/streaming");
    expect(snapshotToDb(db, { asOfDate: day })).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS c FROM prices").get() as { c: number }).c).toBe(0);
  });

  it("saveStreamingSnapshot names the skip so the Save button can say why nothing was stored", async () => {
    const { saveStreamingSnapshot } = await import("@/lib/tws/streaming");
    expect(saveStreamingSnapshot(db, { asOfDate: SUNDAY })).toEqual({ pricesSaved: 0, skippedReason: "market_closed" });
    // Mid-session clock: the cached last is today's price only inside the
    // regular session (2026-12-09).
    expect(saveStreamingSnapshot(db, { asOfDate: TRADING_DAY, clock: () => new Date(`${TRADING_DAY}T16:00:00Z`) })).toEqual({
      pricesSaved: 1,
      skippedReason: null,
    });
  });

  it("the stream route returns the skip reason and the Save button words it", () => {
    const route = readFileSync(path.join(process.cwd(), "app/api/tws/stream/route.ts"), "utf8");
    expect(route).toContain("pricesSaved, skippedReason");
    const hook = readFileSync(path.join(process.cwd(), "lib/hooks/useStreamingQuotes.ts"), "utf8");
    expect(hook).toContain("readMutationResult");
    // The words live in one module (lib/ui/live-write-skip-message.ts, pinned
    // byte-for-byte in tests/calendar/live-write-gate.test.ts); the Save
    // button and the sync result both read it.
    const ui = readFileSync(path.join(process.cwd(), "app/dashboard/components/TwsStatus.tsx"), "utf8");
    expect(ui).toContain('liveWriteSkipMessage(saved.skippedReason, "save"');
    expect(ui).toContain('liveWriteSkipMessage(d.skippedReason, "sync"');
    const words = readFileSync(path.join(process.cwd(), "lib/ui/live-write-skip-message.ts"), "utf8");
    expect(words).toContain("Market closed today: nothing dated today stored");
    expect(words).toContain("Market closed today: positions read, nothing dated today stored");
  });

  it("writes the price row on a trading day", async () => {
    const { snapshotToDb } = await import("@/lib/tws/streaming");
    expect(snapshotToDb(db, { asOfDate: TRADING_DAY, clock: () => new Date(`${TRADING_DAY}T16:00:00Z`) })).toBe(1);
    expect(db.prepare("SELECT date, source FROM prices").all()).toEqual([
      { date: TRADING_DAY, source: "tws" },
    ]);
  });
});

// ── After the 20:00 Eastern trade-date rollover (plan 2026-11-27, D6/D7) ──
// Mon 2026-12-07 is a trading day. 21:30 EST is after the rollover; 15:00 is
// the regular session. A clock is injected; no asOfDate is passed, so the
// writer dates the row from that same clock.
const ROLL_DAY = "2026-12-07";
const AT_2130 = new Date("2026-12-08T02:30:00Z");
const AT_1959 = new Date("2026-12-08T00:59:00Z");
const AT_2001 = new Date("2026-12-08T01:01:00Z");
const AT_1500 = new Date("2026-12-07T20:00:00Z");

/** A clock that returns each instant in turn, then repeats the last one. */
function clockSeq(...instants: Date[]): () => Date {
  let i = 0;
  return () => instants[Math.min(i++, instants.length - 1)];
}

describe("syncPortfolio after the trade-date rollover", () => {
  let db: Database.Database;
  let statementRowsBefore: unknown[];

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    mockApi = { getAccountUpdates: vi.fn() };
    // A statement-sourced holdings row and an FX row already dated the day.
    const acct = ibkrId();
    const secId = db
      .prepare("INSERT INTO securities (symbol, security_type, ib_con_id) VALUES ('ZZA', 'Stock', 111)")
      .run().lastInsertRowid as number;
    db.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key) VALUES (?, ?, 7, 140, ?, ?)",
    ).run(acct, secId, ROLL_DAY, `ibkr:pos:${secId}:${ROLL_DAY}`);
    db.prepare("INSERT INTO fx_rates (currency, usd_per_unit, as_of, source) VALUES ('KRW', 0.001, ?, 'ibkr_ledger')").run(
      ROLL_DAY,
    );
    statementRowsBefore = snapshotRows();
  });

  function ibkrId(): number {
    return (db.prepare("SELECT id FROM accounts WHERE name = 'IBKR'").get() as { id: number }).id;
  }
  function count(sql: string, ...params: unknown[]): number {
    return (db.prepare(sql).get(...params) as { c: number }).c;
  }
  function snapshotRows(): unknown[] {
    return [
      db.prepare("SELECT * FROM holdings ORDER BY id").all(),
      db.prepare("SELECT * FROM fx_rates ORDER BY currency").all(),
    ];
  }
  async function sync(clock: () => Date, asOfDate?: string) {
    mockApi!.getAccountUpdates.mockReturnValue(mockObservable(makeAccountUpdate(TWO_POSITIONS, 1000, 100)));
    const mod = await import("@/lib/tws/positions");
    return mod.syncPortfolio(db, { ibkrAccountCode: "U1234567", clock, ...(asOfDate ? { asOfDate } : {}) });
  }

  it("at 21:30 writes no dated row, leaves the existing rows byte-identical and still updates metadata", async () => {
    const result = await sync(() => AT_2130);

    expect(result.skippedReason).toBe("after_trade_date_rollover");
    expect(result.positionsSynced).toBe(0);
    expect(result.pricesSaved).toBe(0);
    expect(result.snapshotInserted).toBe(false);
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE source_key LIKE 'tws-%'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM prices WHERE date = ?", ROLL_DAY)).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM monthly_snapshots WHERE month_end_date = ?", ROLL_DAY)).toBe(0);
    expect(snapshotRows()).toEqual(statementRowsBefore);
    expect(
      db.prepare("SELECT symbol, ib_con_id FROM securities WHERE symbol IN ('ZZA','ZZB') ORDER BY symbol").all(),
    ).toEqual([
      { symbol: "ZZA", ib_con_id: 111 },
      { symbol: "ZZB", ib_con_id: 222 },
    ]);
  });

  it("at 15:00 writes holdings, prices and the account snapshot as before", async () => {
    const result = await sync(() => AT_1500);

    expect(result.skippedReason).toBeNull();
    expect(result.positionsSynced).toBe(2);
    expect(result.pricesSaved).toBe(2);
    expect(result.snapshotInserted).toBe(true);
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE as_of_date = ? AND source_key LIKE 'tws-%'", ROLL_DAY)).toBe(2);
    expect(count("SELECT COUNT(*) AS c FROM prices WHERE date = ?", ROLL_DAY)).toBe(2);
    expect(count("SELECT COUNT(*) AS c FROM monthly_snapshots WHERE month_end_date = ? AND source = 'tws'", ROLL_DAY)).toBe(1);
  });

  it("a request that starts at 19:59 and reaches its write at 20:01 writes nothing dated (Review Focus 5)", async () => {
    const result = await sync(clockSeq(AT_1959, AT_2001));

    expect(result.skippedReason).toBe("after_trade_date_rollover");
    expect(result.positionsSynced).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE source_key LIKE 'tws-%'")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM prices")).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM monthly_snapshots WHERE month_end_date = ?", ROLL_DAY)).toBe(0);
    expect(snapshotRows()).toEqual(statementRowsBefore);
  });

  it("an explicit past asOfDate is never skipped by the rollover rule", async () => {
    const result = await sync(() => AT_2130, "2026-12-04");
    expect(result.skippedReason).toBeNull();
    expect(count("SELECT COUNT(*) AS c FROM holdings WHERE as_of_date = '2026-12-04'")).toBe(2);
  });
});

describe("saveStreamingSnapshot after the trade-date rollover", () => {
  let db: Database.Database;
  let secId: number;

  beforeEach(async () => {
    const { stopStreaming, getQuoteCache } = await import("@/lib/tws/streaming");
    stopStreaming();
    getQuoteCache().clear();
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    secId = db
      .prepare("INSERT INTO securities (symbol, security_type) VALUES ('ZZA', 'Stock')")
      .run().lastInsertRowid as number;
    const acct = (db.prepare("SELECT id FROM accounts WHERE name = 'IBKR'").get() as { id: number }).id;
    db.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key) VALUES (?, ?, 7, 140, ?, ?)",
    ).run(acct, secId, ROLL_DAY, `ibkr:pos:${secId}:${ROLL_DAY}`);
    db.prepare("INSERT INTO fx_rates (currency, usd_per_unit, as_of, source) VALUES ('KRW', 0.001, ?, 'ibkr_ledger')").run(
      ROLL_DAY,
    );
    getQuoteCache().set(secId, {
      securityId: secId,
      symbol: "ZZA",
      last: 25,
      bid: null,
      ask: null,
      close: null,
      change: null,
      changePercent: null,
      volume: null,
      timestamp: Date.now(),
    });
  });

  function rows(): unknown[] {
    return [
      db.prepare("SELECT * FROM holdings ORDER BY id").all(),
      db.prepare("SELECT * FROM fx_rates ORDER BY currency").all(),
      db.prepare("SELECT * FROM prices ORDER BY security_id, date").all(),
    ];
  }

  it("at 21:30 stores no price and names the rollover", async () => {
    const { saveStreamingSnapshot, snapshotToDb } = await import("@/lib/tws/streaming");
    const before = rows();
    expect(saveStreamingSnapshot(db, { clock: () => AT_2130 })).toEqual({
      pricesSaved: 0,
      skippedReason: "after_trade_date_rollover",
    });
    expect(snapshotToDb(db, { clock: () => AT_2130 })).toBe(0);
    expect(rows()).toEqual(before);
  });

  it("at 15:00 stores the price dated the day", async () => {
    const { saveStreamingSnapshot } = await import("@/lib/tws/streaming");
    expect(saveStreamingSnapshot(db, { clock: () => AT_1500 })).toEqual({ pricesSaved: 1, skippedReason: null });
    expect(db.prepare("SELECT date FROM prices WHERE security_id = ?").all(secId)).toEqual([{ date: ROLL_DAY }]);
  });

  it("re-checks right before the write: 19:59 at the start, 20:01 at the write stores nothing", async () => {
    const { saveStreamingSnapshot } = await import("@/lib/tws/streaming");
    const before = rows();
    expect(saveStreamingSnapshot(db, { clock: clockSeq(AT_1959, AT_2001) })).toEqual({
      pricesSaved: 0,
      skippedReason: "after_trade_date_rollover",
    });
    expect(rows()).toEqual(before);
  });
});
