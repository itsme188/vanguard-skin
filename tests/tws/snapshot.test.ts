import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { IBApiTickType, MarketDataType } from "@stoqey/ib";

// Mock the TWS client module
vi.mock("@/lib/tws/client", () => ({
  getIbApi: vi.fn(),
}));

import { getIbApi } from "@/lib/tws/client";
import { fetchSnapshotPrices, tickPriorityFor } from "@/lib/tws/snapshot";
import { getTaxInputGeneration } from "@/lib/compute/tax-convention";
import { marketDataTypeGeneration } from "@/lib/tws/market-data-type";

const mockedGetIbApi = vi.mocked(getIbApi);

// A fixed TRADING day (Fri 2026-01-02). Passed as asOfDate so the new
// market-closed guard in fetchSnapshotPrices is deterministic regardless of
// when the suite runs (it would otherwise early-return on a weekend/holiday).
const TRADING_DAY = "2026-01-02";

// Fixed ET wall-clock times so tick-priority tests are deterministic
// regardless of when the suite actually runs (it would otherwise flip
// between RTH/outside-RTH ordering depending on real time-of-day). Since
// 2026-12-08 a LAST tick is stored only inside the regular session, so every
// test that expects a LAST price stored pins RTH_TIME.
const RTH_TIME = "10:00"; // inside 09:30-16:00 ET
const AFTER_CLOSE_TIME = "17:30"; // outside — after the close
const PRE_OPEN_TIME = "08:00"; // outside — before the open

function seedSecurity(
  db: Database.Database,
  symbol: string,
  opts?: { securityType?: string; conId?: number },
): number {
  const result = db
    .prepare(
      "INSERT INTO securities (symbol, name, security_type, ib_con_id) VALUES (?, ?, ?, ?)",
    )
    .run(symbol, symbol + " Corp", opts?.securityType ?? "stock", opts?.conId ?? 12345);
  const secId = result.lastInsertRowid as number;

  // Default fetch query requires holdings — seed one for each security
  const accountId = ensureAccount(db);
  db.prepare(
    "INSERT OR IGNORE INTO holdings (account_id, security_id, quantity, as_of_date) VALUES (?, ?, 100, '2026-01-01')",
  ).run(accountId, secId);

  return secId;
}

function ensureAccount(db: Database.Database): number {
  const row = db.prepare("SELECT id FROM accounts LIMIT 1").get() as { id: number } | undefined;
  if (row) return row.id;
  return db.prepare("INSERT INTO accounts (name) VALUES ('Test')").run().lastInsertRowid as number;
}

/** Build a mock MutableMarketData Map with given tick entries. */
function mockMarketData(ticks: Array<{ type: number; value: number }>): Map<number, { value: number }> {
  const map = new Map<number, { value: number }>();
  for (const t of ticks) {
    map.set(t.type, { value: t.value });
  }
  return map;
}

describe("fetchSnapshotPrices", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    vi.clearAllMocks();
  });

  it("throws when TWS not connected", async () => {
    mockedGetIbApi.mockReturnValue(null);
    await expect(fetchSnapshotPrices(db)).rejects.toThrow("TWS not connected");
  });

  it("fetches and inserts current price via LAST tick", async () => {
    const secId = seedSecurity(db, "AAPL", { conId: 265598 });
    const today = TRADING_DAY;

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 195.50 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId],
      asOfDate: TRADING_DAY,
      nowEt: RTH_TIME,
    });

    expect(results).toHaveLength(1);
    expect(results[0].symbol).toBe("AAPL");
    expect(results[0].price).toBe(195.50);
    expect(results[0].tickType).toBe("LAST");

    // Verify DB insertion
    const price = db
      .prepare("SELECT close_price, source, date FROM prices WHERE security_id = ?")
      .get(secId) as { close_price: number; source: string; date: string };
    expect(price.close_price).toBe(195.50);
    expect(price.source).toBe("tws");
    expect(price.date).toBe(today);
  });

  it("step 3 D2: the same DELAYED_FROZEN / REALTIME sequence as before, now through the counted setter", async () => {
    const secId = seedSecurity(db, "ZZS", { conId: 7101 });
    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(mockMarketData([{ type: IBApiTickType.LAST, value: 12.5 }])),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);
    const before = marketDataTypeGeneration();
    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });
    expect(mockApi.setMarketDataType.mock.calls).toEqual([[MarketDataType.DELAYED_FROZEN], [MarketDataType.REALTIME]]);
    expect(marketDataTypeGeneration()).toBe(before + 2);
  });

  it("uses CLOSE tick when LAST is not available", async () => {
    const secId = seedSecurity(db, "MSFT", { conId: 100 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.CLOSE, value: 420.00 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });
    expect(results[0].price).toBe(420.00);
    expect(results[0].tickType).toBe("CLOSE");
  });

  it("uses DELAYED_LAST as fallback", async () => {
    const secId = seedSecurity(db, "VTI", { conId: 200 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.DELAYED_LAST, value: 250.75 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId],
      asOfDate: TRADING_DAY,
      nowEt: RTH_TIME,
    });
    expect(results[0].price).toBe(250.75);
    expect(results[0].tickType).toBe("DELAYED_LAST");
  });

  it("uses DELAYED_CLOSE as last resort", async () => {
    const secId = seedSecurity(db, "BND", { conId: 300 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.DELAYED_CLOSE, value: 72.30 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });
    expect(results[0].price).toBe(72.30);
    expect(results[0].tickType).toBe("DELAYED_CLOSE");
  });

  it("prefers LAST over CLOSE when both present, during RTH", async () => {
    const secId = seedSecurity(db, "GOOG", { conId: 400 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([
          { type: IBApiTickType.CLOSE, value: 170.00 },
          { type: IBApiTickType.LAST, value: 175.50 },
        ]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId],
      asOfDate: TRADING_DAY,
      nowEt: RTH_TIME,
    });
    expect(results[0].price).toBe(175.50);
    expect(results[0].tickType).toBe("LAST");
  });

  it("prefers CLOSE over LAST when both present, after the close (AH poisoning fix)", async () => {
    const secId = seedSecurity(db, "NET", { conId: 401 });

    // Mirrors the verified live bug: an after-hours LAST print (330.00, an
    // AH earnings spike) must never be stored once the 30-min background sync
    // runs post-market. (2026-12-08: before 20:00 Eastern the CLOSE tick is
    // the PREVIOUS session's close, so it is stored under that session; see
    // the "session dating" block below.)
    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([
          { type: IBApiTickType.LAST, value: 330.0 },
          { type: IBApiTickType.CLOSE, value: 284.43 },
        ]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId],
      asOfDate: TRADING_DAY,
      nowEt: AFTER_CLOSE_TIME,
    });
    expect(results[0].price).toBe(284.43);
    expect(results[0].tickType).toBe("CLOSE");
  });

  it("prefers CLOSE over LAST when both present, before the open", async () => {
    const secId = seedSecurity(db, "NET", { conId: 402 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([
          { type: IBApiTickType.LAST, value: 330.0 },
          { type: IBApiTickType.CLOSE, value: 284.43 },
        ]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId],
      asOfDate: TRADING_DAY,
      nowEt: PRE_OPEN_TIME,
    });
    expect(results[0].price).toBe(284.43);
    expect(results[0].tickType).toBe("CLOSE");
  });

  it("reports no_price when snapshot returns empty map", async () => {
    const secId = seedSecurity(db, "WEIRD", { conId: 500 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(new Map()),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const progressEvents: Array<{ status: string }> = [];
    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId],
      asOfDate: TRADING_DAY,
      onProgress: (p) => progressEvents.push({ status: p.status }),
    });

    expect(results[0].price).toBeNull();
    expect(results[0].tickType).toBe("NONE");

    // No price written to DB
    const count = db
      .prepare("SELECT COUNT(*) as c FROM prices WHERE security_id = ?")
      .get(secId) as { c: number };
    expect(count.c).toBe(0);

    // Progress reported no_price
    expect(progressEvents.some((e) => e.status === "no_price")).toBe(true);
  });

  it("handles per-security errors without aborting batch", async () => {
    const secId1 = seedSecurity(db, "GOOD", { conId: 600 });
    const secId2 = seedSecurity(db, "BAD", { conId: 700 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockImplementation((contract: { conId?: number }) => {
        if (contract.conId === 700) {
          return Promise.reject(new Error("No market data for BAD"));
        }
        return Promise.resolve(
          mockMarketData([{ type: IBApiTickType.LAST, value: 100.0 }]),
        );
      }),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId1, secId2],
      asOfDate: TRADING_DAY,
      nowEt: RTH_TIME,
    });

    expect(results).toHaveLength(2);

    const good = results.find((r) => r.symbol === "GOOD");
    expect(good?.price).toBe(100.0);
    expect(good?.error).toBeUndefined();

    const bad = results.find((r) => r.symbol === "BAD");
    expect(bad?.price).toBeNull();
    expect(bad?.error).toBe("No market data for BAD");
  });

  it("overwrites existing price for same date (INSERT OR REPLACE)", async () => {
    const secId = seedSecurity(db, "TSLA", { conId: 800 });
    const today = TRADING_DAY;

    // Pre-insert a price from a different source
    db.prepare(
      "INSERT INTO prices (security_id, date, close_price, source) VALUES (?, ?, ?, ?)",
    ).run(secId, today, 200.0, "manual");

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 215.0 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });

    const price = db
      .prepare("SELECT close_price, source FROM prices WHERE security_id = ? AND date = ?")
      .get(secId, today) as { close_price: number; source: string };
    expect(price.close_price).toBe(215.0);
    expect(price.source).toBe("tws");
  });

  it("sets DELAYED_FROZEN market data type and resets to REALTIME", async () => {
    seedSecurity(db, "TEST", { conId: 900 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 50.0 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    await fetchSnapshotPrices(db, { asOfDate: TRADING_DAY, nowEt: RTH_TIME });

    // First call should set DELAYED_FROZEN (4), last call should reset to REALTIME (1)
    const calls = mockApi.setMarketDataType.mock.calls;
    expect(calls[0][0]).toBe(4); // MarketDataType.DELAYED_FROZEN
    expect(calls[calls.length - 1][0]).toBe(1); // MarketDataType.REALTIME
  });

  it("ignores zero and negative price values", async () => {
    const secId = seedSecurity(db, "ZERO", { conId: 1000 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([
          { type: IBApiTickType.LAST, value: 0 },
          { type: IBApiTickType.CLOSE, value: -1 },
        ]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });
    expect(results[0].price).toBeNull();
    expect(results[0].tickType).toBe("NONE");
  });

  it("includes mutual funds in default fetch (all held securities)", async () => {
    seedSecurity(db, "VTI", { conId: 1100 }); // stock — included
    seedSecurity(db, "VTSAX", { securityType: "Mutual Fund", conId: 1200 }); // also included

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 100.0 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, { asOfDate: TRADING_DAY, nowEt: RTH_TIME });

    // Both should be fetched — snapshot now covers all held securities
    expect(results).toHaveLength(2);
    const symbols = results.map((r) => r.symbol).sort();
    expect(symbols).toEqual(["VTI", "VTSAX"]);
  });

  it("reports progress with onProgress callback", async () => {
    seedSecurity(db, "A", { conId: 1 });
    seedSecurity(db, "B", { conId: 2 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 50.0 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const events: Array<{ symbol: string; status: string }> = [];
    await fetchSnapshotPrices(db, {
      asOfDate: TRADING_DAY,
      nowEt: RTH_TIME,
      onProgress: (p) => events.push({ symbol: p.symbol, status: p.status }),
    });

    // Each security should have fetching + done events
    const fetchingEvents = events.filter((e) => e.status === "fetching");
    const doneEvents = events.filter((e) => e.status === "done");
    expect(fetchingEvents.length).toBe(2);
    expect(doneEvents.length).toBe(2);
  });

  it("writes nothing on a market-closed day (weekend) — no phantom rows", async () => {
    const secId = seedSecurity(db, "AAPL", { conId: 1 });

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 195.5 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    // 2026-01-03 is a Saturday → market closed → early return, no DB writes,
    // no TWS request. This is the guard that stops phantom weekend rows like
    // the 2026-05-31 (Sunday) prices behind the bad "Significant Moves" email.
    const results = await fetchSnapshotPrices(db, {
      securityIds: [secId],
      asOfDate: "2026-01-03",
    });

    expect(results).toEqual([]);
    const count = db.prepare("SELECT COUNT(*) as c FROM prices").get() as { c: number };
    expect(count.c).toBe(0);
    expect(mockApi.getMarketDataSnapshot).not.toHaveBeenCalled();
  });

  // ── After the 20:00 Eastern trade-date rollover (plan 2026-11-27, D6/D7) ──
  // Mon 2026-12-07 is a trading day. No asOfDate: the date comes from the clock.
  describe("after the trade-date rollover", () => {
    const ROLL_DAY = "2026-12-07";
    const AT_2130 = new Date("2026-12-08T02:30:00Z");
    const AT_1959 = new Date("2026-12-08T00:59:00Z");
    const AT_2001 = new Date("2026-12-08T01:01:00Z");
    const AT_1500 = new Date("2026-12-07T20:00:00Z");
    function clockSeq(...instants: Date[]): () => Date {
      let i = 0;
      return () => instants[Math.min(i++, instants.length - 1)];
    }

    let secId: number;
    let before: unknown[];
    let mockApi: { setMarketDataType: ReturnType<typeof vi.fn>; getMarketDataSnapshot: ReturnType<typeof vi.fn> };
    beforeEach(() => {
      secId = seedSecurity(db, "ZZQ", { conId: 9101 });
      const accountId = ensureAccount(db);
      db.prepare(
        "INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key) VALUES (?, ?, 7, 140, ?, ?)",
      ).run(accountId, secId, ROLL_DAY, `ibkr:pos:${secId}:${ROLL_DAY}`);
      db.prepare("INSERT INTO fx_rates (currency, usd_per_unit, as_of, source) VALUES ('KRW', 0.001, ?, 'ibkr_ledger')").run(
        ROLL_DAY,
      );
      before = [
        db.prepare("SELECT * FROM holdings ORDER BY id").all(),
        db.prepare("SELECT * FROM fx_rates ORDER BY currency").all(),
      ];
      mockApi = {
        setMarketDataType: vi.fn(),
        getMarketDataSnapshot: vi.fn().mockResolvedValue(mockMarketData([{ type: IBApiTickType.CLOSE, value: 30.5 }])),
      };
      mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);
    });
    function after(): unknown[] {
      return [
        db.prepare("SELECT * FROM holdings ORDER BY id").all(),
        db.prepare("SELECT * FROM fx_rates ORDER BY currency").all(),
      ];
    }
    function priceCount(): number {
      return (db.prepare("SELECT COUNT(*) AS c FROM prices WHERE date = ?").get(ROLL_DAY) as { c: number }).c;
    }

    it("at 21:30 writes nothing dated and sends no request", async () => {
      const results = await fetchSnapshotPrices(db, { securityIds: [secId], nowEt: "21:30", clock: () => AT_2130 });
      expect(results).toEqual([]);
      expect(priceCount()).toBe(0);
      expect(after()).toEqual(before);
      expect(mockApi.getMarketDataSnapshot).not.toHaveBeenCalled();
    });

    it("at 15:00 writes the price dated the day", async () => {
      mockApi.getMarketDataSnapshot.mockResolvedValue(mockMarketData([{ type: IBApiTickType.LAST, value: 30.5 }]));
      await fetchSnapshotPrices(db, { securityIds: [secId], nowEt: "15:00", clock: () => AT_1500 });
      expect(db.prepare("SELECT date, close_price FROM prices WHERE security_id = ?").all(secId)).toEqual([
        { date: ROLL_DAY, close_price: 30.5 },
      ]);
    });

    it("re-checks right before the write: 19:59 at the start, 20:01 at the write stores nothing", async () => {
      const results = await fetchSnapshotPrices(db, {
        securityIds: [secId],
        nowEt: "19:59",
        clock: clockSeq(AT_1959, AT_2001),
      });
      expect(mockApi.getMarketDataSnapshot).toHaveBeenCalledTimes(1);
      // Nothing stored, so nothing returned: callers count results as prices updated.
      expect(results).toEqual([]);
      expect((db.prepare("SELECT COUNT(*) AS c FROM prices").get() as { c: number }).c).toBe(0);
      expect(after()).toEqual(before);
      // The market-data type is still put back to real time.
      expect(mockApi.setMarketDataType.mock.calls).toEqual([[MarketDataType.DELAYED_FROZEN], [MarketDataType.REALTIME]]);
    });

    it("with no nowEt, the start clock reading picks the tick priority", async () => {
      mockApi.getMarketDataSnapshot.mockResolvedValue(
        mockMarketData([
          { type: IBApiTickType.LAST, value: 31 },
          { type: IBApiTickType.CLOSE, value: 30.5 },
        ]),
      );
      // 15:00 Eastern is inside regular hours: LAST wins.
      const rth = await fetchSnapshotPrices(db, { securityIds: [secId], clock: () => AT_1500 });
      expect(rth[0].tickType).toBe("LAST");
      // 19:59 Eastern is outside regular hours: CLOSE wins.
      const evening = await fetchSnapshotPrices(db, { securityIds: [secId], clock: () => AT_1959 });
      expect(evening[0].tickType).toBe("CLOSE");
    });

    it("an explicit past asOfDate is never skipped by the rollover rule", async () => {
      await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: "2026-12-04", nowEt: "21:30", clock: () => AT_2130 });
      expect(db.prepare("SELECT date FROM prices WHERE security_id = ?").all(secId)).toEqual([{ date: "2026-12-04" }]);
    });
  });
});

// 2026-12-08: TWS rows appeared one session behind. Before about 20:15
// Eastern, IBKR's CLOSE tick is the PREVIOUS session's close (verified on
// every stored row since August against daily bars), and the snapshot stamped
// it with today's date. The dating rule now follows the tick: a session price
// (LAST / DELAYED_LAST) during the regular session is dated today; a CLOSE /
// DELAYED_CLOSE read before the 20:00 rollover is dated the previous trading
// day. US-dollar listings only; a foreign listing keeps its old dating.
describe("fetchSnapshotPrices — session dating", () => {
  let db: Database.Database;
  // Fri 2026-01-02; the previous trading day is Wed 2025-12-31 (Jan 1 closed).
  const DAY = "2026-01-02";
  const PREV = "2025-12-31";

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    vi.clearAllMocks();
  });

  function mockTicks(ticks: Array<{ type: number; value: number }>) {
    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(mockMarketData(ticks)),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);
  }

  function rows(secId: number) {
    return db
      .prepare("SELECT date, close_price FROM prices WHERE security_id = ? ORDER BY date")
      .all(secId);
  }

  it("after the close, stores the CLOSE tick under the previous trading day and nothing under today", async () => {
    const secId = seedSecurity(db, "ZZNET", { conId: 7001 });
    mockTicks([
      { type: IBApiTickType.LAST, value: 330.0 },
      { type: IBApiTickType.CLOSE, value: 296.79 },
    ]);
    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "16:28" });
    expect(rows(secId)).toEqual([{ date: PREV, close_price: 296.79 }]);
    expect(results[0]).toMatchObject({ price: 296.79, tickType: "CLOSE", priceDate: PREV });
  });

  it("before the open, stores the CLOSE tick under the previous trading day", async () => {
    const secId = seedSecurity(db, "ZZPRE", { conId: 7002 });
    mockTicks([
      { type: IBApiTickType.LAST, value: 12.4 },
      { type: IBApiTickType.DELAYED_CLOSE, value: 12.0 },
    ]);
    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "08:00" });
    expect(rows(secId)).toEqual([{ date: PREV, close_price: 12.0 }]);
  });

  it("during the session, stores LAST under today and CLOSE under the previous trading day", async () => {
    const secId = seedSecurity(db, "ZZRTH", { conId: 7003 });
    mockTicks([
      { type: IBApiTickType.LAST, value: 175.5 },
      { type: IBApiTickType.CLOSE, value: 170.0 },
    ]);
    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "10:00" });
    expect(rows(secId)).toEqual([
      { date: PREV, close_price: 170.0 },
      { date: DAY, close_price: 175.5 },
    ]);
    // The result reports the price dated today.
    expect(results[0]).toMatchObject({ price: 175.5, tickType: "LAST", priceDate: DAY });
  });

  it("during the session, a CLOSE tick alone is never dated today", async () => {
    const secId = seedSecurity(db, "ZZCLS", { conId: 7004 });
    mockTicks([{ type: IBApiTickType.CLOSE, value: 50.0 }]);
    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "11:00" });
    expect(rows(secId)).toEqual([{ date: PREV, close_price: 50.0 }]);
  });

  it("after an early close, a LAST tick is not stored under today", async () => {
    // Fri 2026-11-27 closes at 13:00 Eastern; the previous trading day is Wed 11-25.
    const secId = seedSecurity(db, "ZZEARLY", { conId: 7005 });
    mockTicks([
      { type: IBApiTickType.LAST, value: 20.5 },
      { type: IBApiTickType.CLOSE, value: 20.0 },
    ]);
    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: "2026-11-27", nowEt: "14:00" });
    expect(rows(secId)).toEqual([{ date: "2026-11-25", close_price: 20.0 }]);
  });

  it("an after-hours LAST with no CLOSE stores nothing", async () => {
    const secId = seedSecurity(db, "ZZAH", { conId: 7006 });
    mockTicks([{ type: IBApiTickType.LAST, value: 99.0 }]);
    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "17:30" });
    expect(rows(secId)).toEqual([]);
    expect(results[0]).toMatchObject({ price: null, priceDate: null });
  });

  it("an option takes the same dating as a stock", async () => {
    const secId = seedSecurity(db, "ZZ    260116C00100000", { securityType: "option", conId: 7007 });
    mockTicks([{ type: IBApiTickType.CLOSE, value: 3.2 }]);
    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "18:00" });
    expect(rows(secId)).toEqual([{ date: PREV, close_price: 3.2 }]);
  });

  it("a foreign listing keeps the old dating (CLOSE under today after the US close)", async () => {
    const secId = seedSecurity(db, "ZZKR", { conId: 7008 });
    db.prepare("UPDATE securities SET currency = 'KRW' WHERE id = ?").run(secId);
    mockTicks([{ type: IBApiTickType.CLOSE, value: 1_697_000 }]);
    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "17:30" });
    expect(rows(secId)).toEqual([{ date: DAY, close_price: 1_697_000 }]);
  });

  it("bumps the synthetic-close check with the dates actually written", async () => {
    const secId = seedSecurity(db, "ZZBUMP", { conId: 7009 });
    const acct = ensureAccount(db);
    // The held row seeded on 2026-01-01 becomes a statement-origin tombstone.
    // Only a price dated on or before 01-01 moves the synthetic close: the
    // CLOSE stored under 2025-12-31 does; one wrongly dated 01-02 would not.
    db.prepare(
      "INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, 0, '2026-01-01', 'recon:closed-equity:z:stmt')",
    ).run(acct, secId);
    const before = getTaxInputGeneration(db);
    mockTicks([{ type: IBApiTickType.CLOSE, value: 41.0 }]);
    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: DAY, nowEt: "17:00" });
    expect(getTaxInputGeneration(db)).toBe(before + 1);
  });
});

describe("fetchSnapshotPrices — synthetic-close price bump (reconciler-hardening, spec §4)", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    vi.clearAllMocks();
  });

  it("does not bump for a routine snapshot of a held (non-tombstoned) security", async () => {
    const secId = seedSecurity(db, "AAPL", { conId: 265598 }); // seeds one qty=100 holding
    const before = getTaxInputGeneration(db);

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 195.5 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });

    expect(getTaxInputGeneration(db)).toBe(before);
  });

  it("bumps when the snapshot price lands at/before a tombstoned security's zero date — isolated PRICE path (Codex plan-review F8): fetchSnapshotPrices never writes to `holdings`", async () => {
    const secId = seedSecurity(db, "GONE", { conId: 999 }); // auto-seeds a held row on 2026-01-01
    const acctId = ensureAccount(db);
    // Sold since: a NEWER row makes the latest holdings row for GONE a tombstone.
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key)
       VALUES (?, ?, 0, ?, 'recon:closed-equity:g:stmt')`,
    ).run(acctId, secId, TRADING_DAY);
    const before = getTaxInputGeneration(db);

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 12.34 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });

    expect(results[0].price).toBe(12.34);
    expect(getTaxInputGeneration(db)).toBe(before + 1);
  });

  it("does NOT bump when the zero row is a LIVE-origin tombstone (:live) — the engine mints no close from it (2026-10-02 §2.3)", async () => {
    const secId = seedSecurity(db, "ZZLIVE", { conId: 998 });
    const acctId = ensureAccount(db);
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key)
       VALUES (?, ?, 0, ?, 'recon:closed-equity:g:live')`,
    ).run(acctId, secId, TRADING_DAY);
    const before = getTaxInputGeneration(db);

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockResolvedValue(
        mockMarketData([{ type: IBApiTickType.LAST, value: 10 }]),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    const results = await fetchSnapshotPrices(db, { securityIds: [secId], asOfDate: TRADING_DAY, nowEt: RTH_TIME });

    expect(results[0].price).toBe(10);
    expect(getTaxInputGeneration(db)).toBe(before);
  });

  it("a DB-level abort rolls back every deferred price write in the batch together (merged write+bump transaction — fails against the old per-security immediate-write structure)", async () => {
    const secA = seedSecurity(db, "AAA", { conId: 111 });
    const secB = seedSecurity(db, "BBB", { conId: 222 });
    // Tombstone AAA at TRADING_DAY (review fix): without this, no tombstoned
    // holdings row exists at all, so a "generation unchanged" assertion
    // proves nothing about bump rollback — it would pass even if the bump
    // call were never wired up. With it, AAA's price write ALONE would have
    // bumped the generation had it persisted.
    const acctId = ensureAccount(db);
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key)
       VALUES (?, ?, 0, ?, 'recon:closed-equity:g:stmt')`,
    ).run(acctId, secA, TRADING_DAY);
    const before = getTaxInputGeneration(db);

    const mockApi = {
      setMarketDataType: vi.fn(),
      getMarketDataSnapshot: vi.fn().mockImplementation((contract: { conId?: number }) =>
        Promise.resolve(
          mockMarketData([
            { type: IBApiTickType.LAST, value: contract.conId === 111 ? 100 : 999999 },
          ]),
        ),
      ),
    };
    mockedGetIbApi.mockReturnValue(mockApi as unknown as ReturnType<typeof getIbApi>);

    db.exec(
      `CREATE TEMP TRIGGER boom BEFORE INSERT ON prices WHEN NEW.close_price = 999999 BEGIN SELECT RAISE(ABORT,'boom'); END`,
    );

    await expect(
      fetchSnapshotPrices(db, { securityIds: [secA, secB], asOfDate: TRADING_DAY, nowEt: RTH_TIME }),
    ).rejects.toThrow();

    // AAA's price must have rolled back together with BBB's aborted insert —
    // both writes and any bump they might have triggered share one transaction.
    const priceCount = db.prepare("SELECT COUNT(*) c FROM prices").get() as { c: number };
    expect(priceCount.c).toBe(0);
    expect(getTaxInputGeneration(db)).toBe(before);
  });
});

describe("tickPriorityFor", () => {
  const labels = (order: Array<{ tick: number; label: string }>) => order.map((o) => o.label);

  it("puts LAST first during regular trading hours", () => {
    expect(labels(tickPriorityFor("09:30"))).toEqual([
      "LAST",
      "CLOSE",
      "DELAYED_LAST",
      "DELAYED_CLOSE",
    ]);
    expect(labels(tickPriorityFor("12:00"))).toEqual([
      "LAST",
      "CLOSE",
      "DELAYED_LAST",
      "DELAYED_CLOSE",
    ]);
    expect(labels(tickPriorityFor("15:59"))).toEqual([
      "LAST",
      "CLOSE",
      "DELAYED_LAST",
      "DELAYED_CLOSE",
    ]);
  });

  it("puts CLOSE first before the open", () => {
    expect(labels(tickPriorityFor("00:00"))).toEqual([
      "CLOSE",
      "DELAYED_CLOSE",
      "LAST",
      "DELAYED_LAST",
    ]);
    expect(labels(tickPriorityFor("09:29"))).toEqual([
      "CLOSE",
      "DELAYED_CLOSE",
      "LAST",
      "DELAYED_LAST",
    ]);
  });

  it("puts CLOSE first at and after the 16:00 close (boundary is OUTSIDE RTH)", () => {
    expect(labels(tickPriorityFor("16:00"))).toEqual([
      "CLOSE",
      "DELAYED_CLOSE",
      "LAST",
      "DELAYED_LAST",
    ]);
    expect(labels(tickPriorityFor("20:00"))).toEqual([
      "CLOSE",
      "DELAYED_CLOSE",
      "LAST",
      "DELAYED_LAST",
    ]);
    expect(labels(tickPriorityFor("23:59"))).toEqual([
      "CLOSE",
      "DELAYED_CLOSE",
      "LAST",
      "DELAYED_LAST",
    ]);
  });
});
