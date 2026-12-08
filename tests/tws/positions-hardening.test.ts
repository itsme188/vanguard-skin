/**
 * Tombstone-supersession + synthetic-close price bump tests for
 * lib/tws/positions.ts::syncPortfolio (Task 6, spec 2026-08-31
 * reconciler-hardening §4). Mirrors the mocking idiom in
 * tests/tws/positions.test.ts (mock @stoqey/ib Observable helpers, dynamic
 * import of the module under test so it picks up the mock).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { SecType } from "@stoqey/ib";
import { getTaxInputGeneration } from "@/lib/compute/tax-convention";
import { countReconRowsOnDate } from "@/lib/mutations/closed-equity";
import { todayET } from "@/lib/calendar/date-utils";

// ── Mock @stoqey/ib Observable helpers (same shape as positions.test.ts) ──

function mockObservable<T>(value: T) {
  return {
    subscribe(observer: { next: (v: T) => void; error?: (e: Error) => void }) {
      const timer = setTimeout(() => observer.next(value), 5);
      return { unsubscribe: () => clearTimeout(timer) };
    },
  };
}

function makeAccountUpdate(
  positions: Array<{
    account?: string;
    symbol: string;
    secType?: string;
    conId?: number;
    pos: number;
    avgCost?: number;
    marketPrice?: number;
    marketValue?: number;
    currency?: string;
  }>,
  nlv: number,
  cash: number,
) {
  const portfolio = new Map<string, unknown[]>();
  for (const p of positions) {
    const acct = p.account ?? "U1234567";
    if (!portfolio.has(acct)) portfolio.set(acct, []);
    portfolio.get(acct)!.push({
      account: acct,
      contract: {
        symbol: p.symbol,
        secType: p.secType ?? SecType.STK,
        conId: p.conId ?? Math.floor(Math.random() * 100000),
        exchange: "SMART",
        currency: p.currency ?? "USD",
        localSymbol: p.symbol,
      },
      pos: p.pos,
      avgCost: p.avgCost ?? 0,
      marketPrice: p.marketPrice ?? 0,
      marketValue: p.marketValue ?? p.pos * (p.marketPrice ?? 0),
      unrealizedPNL: 0,
      realizedPNL: 0,
    });
  }

  const summaryValues = new Map([
    ["NetLiquidation", new Map([["USD", { value: String(nlv), ingressTm: Date.now() }]])],
    ["TotalCashValue", new Map([["USD", { value: String(cash), ingressTm: Date.now() }]])],
  ]);
  const value = new Map([["U1234567", summaryValues]]);

  return { all: { portfolio, value } };
}

let mockApi: { getAccountUpdates: ReturnType<typeof vi.fn> } | null = null;

vi.mock("@/lib/tws/client", () => ({
  getIbApi: () => mockApi,
}));

const TEST_ACCOUNT = "U1234567";


// Pin the clock to a trading day (Wed 2026-03-11, midday Eastern). The sync
// writes nothing dated on a closed market day (DECISIONS 2026-10-26 item 1),
// so a weekend or holiday run must not change what these tests see. Only Date
// is faked; the mock observables' setTimeout stays real.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-11T16:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("syncPortfolio — tombstone-supersession + price bumps (reconciler-hardening, spec §4)", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    mockApi = { getAccountUpdates: vi.fn() };
  });

  async function getSyncPortfolio() {
    const mod = await import("@/lib/tws/positions");
    return (dbArg: Database.Database, opts?: Record<string, unknown>) =>
      mod.syncPortfolio(dbArg, { ibkrAccountCode: TEST_ACCOUNT, ...opts });
  }

  function ibkrAccountId(): number {
    return (db.prepare("SELECT id FROM accounts WHERE name = 'IBKR'").get() as { id: number }).id;
  }
  function seedSecurity(symbol: string): number {
    return (
      db
        .prepare(`INSERT INTO securities (symbol, security_type) VALUES (?, 'Stock') RETURNING id`)
        .get(symbol) as { id: number }
    ).id;
  }
  function seedTombstone(
    accountId: number,
    securityId: number,
    date: string,
    origin: ":live" | ":stmt" = ":live",
  ): void {
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key)
       VALUES (?, ?, 0, ?, ?)`,
    ).run(accountId, securityId, date, `recon:closed-equity:${accountId}:${securityId}:${date}${origin}`);
  }
  const today = () => todayET(); // matches syncPortfolio's own `today` (the Eastern market day)

  // Spec 2026-10-02 statement-only synthetic closes §2.3: the engine reads
  // statement-grade holdings only, so a newer-date live re-buy over ANY
  // tombstone is a live-data event — it neither cancels a statement close
  // nor creates one — and must not bump.
  it.each([":live", ":stmt"] as const)(
    "does NOT bump on a newer-date re-buy over an older %s tombstone",
    async (origin) => {
      const acctId = ibkrAccountId();
      const secId = seedSecurity("ZZA");
      seedTombstone(acctId, secId, "2000-01-01", origin);
      const before = getTaxInputGeneration(db);

      mockApi!.getAccountUpdates.mockReturnValue(
        mockObservable(
          makeAccountUpdate([{ symbol: "ZZA", pos: 50, avgCost: 200, marketPrice: 250, conId: 111 }], 1000, 500),
        ),
      );

      const syncPortfolio = await getSyncPortfolio();
      const result = await syncPortfolio(db);

      expect(result.positionsSynced).toBe(1);
      expect(getTaxInputGeneration(db)).toBe(before);
    },
  );

  // The broader UTC sweep: at 19:30 Eastern in winter (EST) the UTC day has
  // already rolled. An evening sync belongs to the Eastern market day, the
  // same stamp lib/tws/snapshot.ts uses, never the UTC day that has not
  // started. (From 20:00 Eastern nothing dated is written at all, plan
  // 2026-11-27 D6; tests/tws/closed-market-day-writers.test.ts pins that.)
  it("an evening sync (19:30 Eastern, UTC already tomorrow) stamps holdings and the account snapshot with the Eastern day, and stores no mark", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-08T00:30:00Z"));
    try {
      const acctId = ibkrAccountId();
      mockApi!.getAccountUpdates.mockReturnValue(
        mockObservable(
          makeAccountUpdate([{ symbol: "ZZA", pos: 50, avgCost: 200, marketPrice: 250, conId: 111 }], 1000, 500),
        ),
      );

      const syncPortfolio = await getSyncPortfolio();
      const result = await syncPortfolio(db);
      expect(result.positionsSynced).toBe(1);

      const holdingDays = db
        .prepare("SELECT DISTINCT as_of_date AS d FROM holdings WHERE account_id = ? AND quantity != 0")
        .all(acctId) as Array<{ d: string }>;
      expect(holdingDays).toEqual([{ d: "2026-12-07" }]);
      // 19:30 is after the close: the broker mark is not stored under the
      // day at all (2026-12-08; the snapshot step stores the official close).
      const priceDays = db.prepare("SELECT DISTINCT date AS d FROM prices").all() as Array<{ d: string }>;
      expect(priceDays).toEqual([]);
      const snapshotDays = db
        .prepare("SELECT DISTINCT month_end_date AS d FROM monthly_snapshots WHERE account_id = ?")
        .all(acctId) as Array<{ d: string }>;
      expect(snapshotDays).toEqual([{ d: "2026-12-07" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("same-date REPLACE of a :live tombstone does NOT bump", async () => {
    const acctId = ibkrAccountId();
    const secId = seedSecurity("SPY");
    seedTombstone(acctId, secId, today(), ":live");
    expect(countReconRowsOnDate(db, acctId, today())).toBe(1);
    const before = getTaxInputGeneration(db);

    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate([{ symbol: "SPY", pos: 10, avgCost: 400, marketPrice: 420, conId: 222 }], 1000, 500),
      ),
    );

    const syncPortfolio = await getSyncPortfolio();
    await syncPortfolio(db);

    expect(countReconRowsOnDate(db, acctId, today())).toBe(0);
    expect(getTaxInputGeneration(db)).toBe(before);
  });

  it("same-date REPLACE of a :stmt tombstone bumps (statement-grade evidence consumed)", async () => {
    const acctId = ibkrAccountId();
    const secId = seedSecurity("SPY");
    seedTombstone(acctId, secId, today(), ":stmt");
    const before = getTaxInputGeneration(db);

    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate([{ symbol: "SPY", pos: 10, avgCost: 400, marketPrice: 420, conId: 222 }], 1000, 500),
      ),
    );

    const syncPortfolio = await getSyncPortfolio();
    await syncPortfolio(db);

    expect(countReconRowsOnDate(db, acctId, today())).toBe(0);
    expect(getTaxInputGeneration(db)).toBe(before + 1);
  });

  it("routine sync of a held-only book does not bump (no tombstone anywhere)", async () => {
    const before = getTaxInputGeneration(db);

    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate([{ symbol: "AAPL", pos: 100, avgCost: 150, marketPrice: 175, conId: 333 }], 1000, 500),
      ),
    );

    const syncPortfolio = await getSyncPortfolio();
    await syncPortfolio(db);

    expect(getTaxInputGeneration(db)).toBe(before);
  });

  it("a throw inside the writer's transaction rolls back writes AND bump together", async () => {
    const acctId = ibkrAccountId();
    const secId = seedSecurity("ZZA");
    // Same-date :stmt tombstone: ZZA's write REPLACES it, which alone bumps —
    // so an unchanged generation below proves the bump rolled back.
    seedTombstone(acctId, secId, today(), ":stmt");
    const before = getTaxInputGeneration(db);

    // No outer transaction wraps this call (discriminating: proves the
    // writer's OWN db.transaction rolls things back, not a caller's). The
    // sentinel quantity aborts the SECOND position's holdings insert, after
    // the first (ZZA, a tombstone re-buy) already wrote.
    db.exec(
      `CREATE TEMP TRIGGER boom BEFORE INSERT ON holdings WHEN NEW.quantity = 424242 BEGIN SELECT RAISE(ABORT,'boom'); END`,
    );

    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate(
          [
            { symbol: "ZZA", pos: 50, avgCost: 200, marketPrice: 250, conId: 111 },
            { symbol: "BOOM", pos: 424242, avgCost: 1, marketPrice: 1, conId: 444 },
          ],
          1000,
          500,
        ),
      ),
    );

    const syncPortfolio = await getSyncPortfolio();
    await expect(syncPortfolio(db)).rejects.toThrow();

    const netRows = db
      .prepare(`SELECT quantity FROM holdings WHERE security_id = ? ORDER BY as_of_date`)
      .all(secId) as { quantity: number }[];
    expect(netRows).toEqual([{ quantity: 0 }]); // only the original tombstone survives
    expect(getTaxInputGeneration(db)).toBe(before);
  });

  it("a price-write failure rolls back the holdings writes it now shares a transaction with (proves the merged commit — this test fails against the pre-fix two-transaction split)", async () => {
    const acctId = ibkrAccountId();
    const secId = seedSecurity("ZZA");
    seedTombstone(acctId, secId, today(), ":stmt"); // a REPLACE here alone would bump
    const before = getTaxInputGeneration(db);

    db.exec(
      `CREATE TEMP TRIGGER boomPrice BEFORE INSERT ON prices WHEN NEW.close_price = 999999 BEGIN SELECT RAISE(ABORT,'boom-price'); END`,
    );

    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate(
          [
            { symbol: "ZZA", pos: 50, avgCost: 200, marketPrice: 250, conId: 111 },
            { symbol: "BOOM", pos: 5, avgCost: 1, marketPrice: 999999, conId: 444 },
          ],
          1000,
          500,
        ),
      ),
    );

    const syncPortfolio = await getSyncPortfolio();
    await expect(syncPortfolio(db)).rejects.toThrow();

    const netRows = db
      .prepare(`SELECT quantity FROM holdings WHERE security_id = ? ORDER BY as_of_date`)
      .all(secId) as { quantity: number }[];
    // ZZA's re-buy holdings write must have rolled back together with the
    // aborted BOOM price insert — only the original tombstone survives.
    expect(netRows).toEqual([{ quantity: 0 }]);
    expect(getTaxInputGeneration(db)).toBe(before);
  });

  it("ghost-row cleanup that reverts a pair to an underlying tombstone does NOT bump — it deletes only live rows the engine never reads (2026-10-02 §2.3)", async () => {
    const acctId = ibkrAccountId();
    const secId = seedSecurity("X");
    seedTombstone(acctId, secId, "2000-01-01"); // pre-existing tombstone, older date

    // Sync 1 (intraday): X reported non-zero today — a live re-buy over the
    // tombstone (no bump: a live-data event).
    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate([{ symbol: "X", pos: 10, avgCost: 5, marketPrice: 6, conId: 555 }], 1000, 500),
      ),
    );
    const syncPortfolio = await getSyncPortfolio();
    await syncPortfolio(db);
    const afterSync1 = getTaxInputGeneration(db);

    // Sync 2 (same day, later intraday): X no longer reported — closed out
    // intraday. Ghost-row cleanup deletes X's today row (absent from this
    // sync's position set), reverting X's latest holdings row back to the
    // OLDER tombstone underneath it — a held→closed transition that neither
    // detector above sees (the delete only touches tws-% rows, so recon
    // counts on today's date are unaffected; newerDateSupersession only
    // fires on a write, and X has no write in this sync at all).
    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate([{ symbol: "OTHER", pos: 1, avgCost: 1, marketPrice: 1, conId: 999 }], 1000, 500),
      ),
    );
    const result2 = await syncPortfolio(db);

    expect(result2.staleRowsRemoved).toBe(1); // X's ghost row was deleted
    expect(getTaxInputGeneration(db)).toBe(afterSync1);

    const xRows = db
      .prepare(`SELECT quantity FROM holdings WHERE security_id = ? ORDER BY as_of_date`)
      .all(secId) as { quantity: number }[];
    // The tombstone from 2000-01-01 is latest again; today's re-buy row is gone.
    expect(xRows.map((r) => r.quantity)).toEqual([0]);
  });

  it("routine two-sync held-only cycle does not bump (ghost-cleanup control — nothing closes, nothing deletes)", async () => {
    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate([{ symbol: "HELD", pos: 100, avgCost: 150, marketPrice: 175, conId: 777 }], 1000, 500),
      ),
    );
    const syncPortfolio = await getSyncPortfolio();
    await syncPortfolio(db);
    const afterSync1 = getTaxInputGeneration(db);

    // Second intraday sync, same day, same position reported again —
    // nothing closed, so ghost-row cleanup deletes nothing.
    mockApi!.getAccountUpdates.mockReturnValue(
      mockObservable(
        makeAccountUpdate([{ symbol: "HELD", pos: 100, avgCost: 150, marketPrice: 176, conId: 777 }], 1000, 500),
      ),
    );
    const result2 = await syncPortfolio(db);

    expect(result2.staleRowsRemoved).toBe(0);
    expect(getTaxInputGeneration(db)).toBe(afterSync1);
  });
});
