import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { fetchAndStoreQuotes } from "@/lib/ibkr/refresh";
import { getSecurityQuote } from "@/lib/queries/security-quotes";
import type { ParsedQuote } from "@/lib/ibkr/market-data";
import type { IbkrOAuthConfig } from "@/lib/ibkr/oauth-client";
import { getTaxInputGeneration } from "@/lib/compute/tax-convention";

// The price writers date a price by the session it describes (2026-12-09,
// lib/ibkr/quote-dating.ts), so a test about something else pins a clock
// inside the regular session; the as-of date still sets the day.
const MIDSESSION = () => new Date("2026-06-08T16:00:00Z");

let db: Database.Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
});

const CFG = {} as IbkrOAuthConfig;

function getIbkrAccount(): number {
  return (db.prepare("SELECT id FROM accounts WHERE name = 'IBKR'").get() as { id: number }).id;
}

function seedSecurity(symbol: string, conid: number | null, type = "Stock"): number {
  return db
    .prepare(
      "INSERT INTO securities (symbol, name, security_type, asset_class, ib_con_id) VALUES (?, ?, ?, 'equity', ?)",
    )
    .run(symbol, `${symbol} Corp`, type, conid).lastInsertRowid as number;
}

function hold(accountId: number, securityId: number, qty: number, sourceKey: string | null = null): void {
  db.prepare(
    "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, ?, '2026-06-08', ?)",
  ).run(accountId, securityId, qty, sourceKey);
}

function watch(securityId: number): void {
  db.prepare("INSERT INTO watchlist (security_id, is_active) VALUES (?, 1)").run(securityId);
}

describe("fetchAndStoreQuotes", () => {
  it("captures quotes for held + watchlist (not unrelated) securities and writes prices", async () => {
    const acct = getIbkrAccount();
    const aapl = seedSecurity("AAPL", 265598);
    const nvda = seedSecurity("NVDA", 4815747);
    const msft = seedSecurity("MSFT", 272093); // neither held nor watchlisted
    hold(acct, aapl, 100);
    watch(nvda);

    let requestedConids: number[] = [];
    const stub = async (
      _cfg: IbkrOAuthConfig,
      _lst: string,
      conids: number[],
    ): Promise<ParsedQuote[]> => {
      requestedConids = conids;
      return [
        { conid: 265598, last: 302.94, bid: null, ask: null, ivUnderlying: 0.2441, hv30d: 0.2322, week52High: 316.94, week52Low: 194.47 },
        { conid: 4815747, last: 140.5, bid: null, ask: null, ivUnderlying: 0.55, hv30d: 0.5, week52High: 195, week52Low: 86 },
      ];
    };

    const res = await fetchAndStoreQuotes(db, CFG, "lst-token", {
      asOfDate: "2026-06-08", clock: MIDSESSION,
      fetchSnapshot: stub,
    });

    // Only held (AAPL) + watchlist (NVDA) conids requested — MSFT (not held) excluded.
    expect(requestedConids.sort()).toEqual([265598, 4815747].sort());
    expect(requestedConids).not.toContain(272093);

    expect(res.securitiesUpdated).toBe(2);
    expect(res.pricesWritten).toBe(2);

    const qa = getSecurityQuote(db, aapl);
    expect(qa!.iv_underlying).toBeCloseTo(0.2441, 4);
    expect(qa!.week52_high).toBe(316.94);

    // Price written at source 'tws' for AAPL.
    const px = db
      .prepare("SELECT close_price, source FROM prices WHERE security_id = ? AND date = '2026-06-08'")
      .get(aapl) as { close_price: number; source: string } | undefined;
    expect(px?.close_price).toBeCloseTo(302.94, 2);
    expect(px?.source).toBe("tws");

    // MSFT untouched.
    expect(getSecurityQuote(db, msft)).toBeNull();
  });

  it("prices held options + bonds as price-only candidates — prices written, no security_quotes row (R1b, probe-verified 2026-07-07)", async () => {
    const acct = getIbkrAccount();
    const aapl = seedSecurity("AAPL", 265598); // held equity — full quote
    const call = seedSecurity("AFRM  270115C00115000", 760270996, "Option");
    const tbill = seedSecurity("912810SA7", 306557971, "Bond");
    const watchedCall = seedSecurity("SPY   270115C00700000", 555000111, "Option"); // watchlist option — NOT a candidate
    hold(acct, aapl, 100);
    hold(acct, call, 2);
    hold(acct, tbill, 10);
    watch(watchedCall);

    let requestedConids: number[] = [];
    const stub = async (
      _cfg: IbkrOAuthConfig,
      _lst: string,
      conids: number[],
    ): Promise<ParsedQuote[]> => {
      requestedConids = [...requestedConids, ...conids];
      return [
        { conid: 265598, last: 302.94, bid: null, ask: null, ivUnderlying: 0.2441, hv30d: 0.2322, week52High: 316.94, week52Low: 194.47 },
        // Option premium per-share (probe: "C8.01" → 8.01); bond par-based (72.53).
        { conid: 760270996, last: 8.01, bid: null, ask: null, ivUnderlying: null, hv30d: null, week52High: null, week52Low: null },
        { conid: 306557971, last: 72.53, bid: null, ask: null, ivUnderlying: null, hv30d: null, week52High: null, week52Low: null },
      ];
    };

    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-07-07", clock: MIDSESSION,
      fetchSnapshot: stub,
      fetchYields: async () => ({}),
    });

    // Held option + bond requested; watchlist option excluded (price-only tier is held-only).
    expect(requestedConids).toContain(760270996);
    expect(requestedConids).toContain(306557971);
    expect(requestedConids).not.toContain(555000111);

    // Prices land for all three; quote rows only for the equity.
    expect(res.pricesWritten).toBe(3);
    expect(res.securitiesUpdated).toBe(1);
    const optPx = db
      .prepare("SELECT close_price, source FROM prices WHERE security_id = ? AND date = '2026-07-07'")
      .get(call) as { close_price: number; source: string } | undefined;
    expect(optPx?.close_price).toBeCloseTo(8.01, 2);
    expect(optPx?.source).toBe("tws");
    const bondPx = db
      .prepare("SELECT close_price FROM prices WHERE security_id = ? AND date = '2026-07-07'")
      .get(tbill) as { close_price: number } | undefined;
    expect(bondPx?.close_price).toBeCloseTo(72.53, 2);
    expect(getSecurityQuote(db, call)).toBeNull();
    expect(getSecurityQuote(db, tbill)).toBeNull();
    expect(getSecurityQuote(db, aapl)!.week52_high).toBe(316.94);
  });

  it("no-ops cleanly when there are no candidate securities", async () => {
    const stub = async (): Promise<ParsedQuote[]> => [];
    const res = await fetchAndStoreQuotes(db, CFG, "lst", { fetchSnapshot: stub });
    expect(res.securitiesUpdated).toBe(0);
    expect(res.pricesWritten).toBe(0);
  });

  it("fills dividend yield via the injected yield fetcher and preserves it across refreshes", async () => {
    // IBKR's snapshot + fundamentals endpoints don't expose yield
    // (probe-verified 2026-06-09) — Finnhub /stock/metric fills it instead,
    // injected DI-style like fetchSnapshot.
    const acct = getIbkrAccount();
    const ko = seedSecurity("KO", 8894);
    hold(acct, ko, 100);

    const snapshotStub = async (): Promise<ParsedQuote[]> => [
      { conid: 8894, last: 81.19, bid: null, ask: null, ivUnderlying: 0.2, hv30d: 0.18, week52High: 90, week52Low: 60 },
    ];

    let requestedSymbols: string[] = [];
    const yieldStub = async (symbols: string[]) => {
      requestedSymbols = symbols;
      return { KO: 3.205 } as Record<string, number | null>;
    };

    await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-06-09", clock: MIDSESSION,
      fetchSnapshot: snapshotStub,
      fetchYields: yieldStub,
    });
    expect(requestedSymbols).toContain("KO");
    expect(getSecurityQuote(db, ko)!.dividend_yield).toBeCloseTo(3.205, 3);

    // Second refresh whose yield fetcher returns nothing (already-fresh
    // candidate not selected / Finnhub down) must keep the known yield.
    await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-06-10", clock: MIDSESSION,
      fetchSnapshot: snapshotStub,
      fetchYields: async () => ({}),
    });
    const q = getSecurityQuote(db, ko)!;
    expect(q.as_of_date).toBe("2026-06-10");
    expect(q.dividend_yield).toBeCloseTo(3.205, 3);
  });

  it("yield-fetcher failure is isolated — quotes still store", async () => {
    const acct = getIbkrAccount();
    const ko = seedSecurity("KO", 8894);
    hold(acct, ko, 100);
    const snapshotStub = async (): Promise<ParsedQuote[]> => [
      { conid: 8894, last: 81.19, bid: null, ask: null, ivUnderlying: 0.2, hv30d: 0.18, week52High: 90, week52Low: 60 },
    ];
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-06-09", clock: MIDSESSION,
      fetchSnapshot: snapshotStub,
      fetchYields: async () => {
        throw new Error("finnhub down");
      },
    });
    expect(res.securitiesUpdated).toBe(1);
    expect(getSecurityQuote(db, ko)!.week52_high).toBe(90);
  });

  it("stores the quote but skips the price write when last is null (warm-up gap)", async () => {
    const acct = getIbkrAccount();
    const aapl = seedSecurity("AAPL", 265598);
    hold(acct, aapl, 100);

    const stub = async (): Promise<ParsedQuote[]> => [
      { conid: 265598, last: null, bid: null, ask: null, ivUnderlying: 0.24, hv30d: 0.23, week52High: 316.94, week52Low: 194.47 },
    ];
    const res = await fetchAndStoreQuotes(db, CFG, "lst", { asOfDate: "2026-06-08", clock: MIDSESSION, fetchSnapshot: stub });

    expect(res.securitiesUpdated).toBe(1);
    expect(res.pricesWritten).toBe(0); // no last → no price row
    expect(getSecurityQuote(db, aapl)!.week52_high).toBe(316.94);
    const px = db.prepare("SELECT COUNT(*) AS c FROM prices WHERE security_id = ?").get(aapl) as { c: number };
    expect(px.c).toBe(0);
  });

  it("skips the prices write on a non-trading day but still caches the quote (weekend phantom guard)", async () => {
    // qa:today-ibkr-holdings--todays-move-all-zero-nontrading-price-pair —
    // quote enrichment wrote source='tws' price rows on weekends/holidays
    // carrying the stale last price, unlike fetchSnapshotPrices which is
    // isMarketClosed-guarded. Every consumer treats the latest prices row per
    // date as that date's close, so a non-trading date must never get a row.
    const acct = getIbkrAccount();
    const aapl = seedSecurity("AAPL", 265598);
    hold(acct, aapl, 100);
    const stub = async (): Promise<ParsedQuote[]> => [
      { conid: 265598, last: 302.94, bid: null, ask: null, ivUnderlying: 0.24, hv30d: 0.23, week52High: 316, week52Low: 194 },
    ];

    // 2026-08-02 is a Sunday.
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-08-02", clock: MIDSESSION,
      fetchSnapshot: stub,
      fetchYields: async () => ({}),
    });

    expect(res.pricesWritten).toBe(0);
    const px = db.prepare("SELECT COUNT(*) AS c FROM prices WHERE security_id = ?").get(aapl) as { c: number };
    expect(px.c).toBe(0);
    // IV/HV/52wk cache is dated metadata, not a close — still written.
    expect(res.securitiesUpdated).toBe(1);
    expect(getSecurityQuote(db, aapl)!.week52_high).toBe(316);
  });
});

describe("fetchAndStoreQuotes — synthetic-close price bump (reconciler-hardening, spec §4)", () => {
  it("does NOT bump for a held-only quote refresh (routine daily sync)", async () => {
    const acct = getIbkrAccount();
    const aapl = seedSecurity("AAPL", 265598);
    hold(acct, aapl, 100); // held, non-zero, no tombstone anywhere
    const before = getTaxInputGeneration(db);

    const stub = async (): Promise<ParsedQuote[]> => [
      { conid: 265598, last: 302.94, bid: null, ask: null, ivUnderlying: 0.24, hv30d: 0.23, week52High: 316, week52Low: 194 },
    ];
    await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-06-08", clock: MIDSESSION,
      fetchSnapshot: stub,
      fetchYields: async () => ({}),
    });

    expect(getTaxInputGeneration(db)).toBe(before);
  });

  it("bumps when the price write lands on a tombstoned-but-watchlisted security — proves the PRICE path, isolated from any holdings write (Codex plan-review F8): fetchAndStoreQuotes never writes to `holdings`", async () => {
    const acct = getIbkrAccount();
    // Control: a normal held security, unrelated to the tombstone.
    const aapl = seedSecurity("AAPL", 265598);
    hold(acct, aapl, 100);
    // GONE: sold (latest — and only — holdings row is quantity 0), but still
    // on the active watchlist, so it remains a quote candidate.
    const gone = seedSecurity("GONE", 999111);
    // Statement-grade tombstone (spec 2026-10-02): only statement evidence
    // anchors a synthetic close, so only it makes a price a tax input.
    hold(acct, gone, 0, "recon:closed-equity:g:stmt");
    watch(gone);

    const before = getTaxInputGeneration(db);
    const stub = async (): Promise<ParsedQuote[]> => [
      { conid: 265598, last: 302.94, bid: null, ask: null, ivUnderlying: 0.24, hv30d: 0.23, week52High: 316, week52Low: 194 },
      { conid: 999111, last: 12.34, bid: null, ask: null, ivUnderlying: null, hv30d: null, week52High: null, week52Low: null },
    ];
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-06-08", clock: MIDSESSION,
      fetchSnapshot: stub,
      fetchYields: async () => ({}),
    });

    expect(res.pricesWritten).toBe(2);
    // No holdings write happened at all in this function — the bump can only
    // be explained by the price write, not a holdings-transition.
    const holdingsCount = db.prepare("SELECT COUNT(*) c FROM holdings").get() as { c: number };
    expect(holdingsCount.c).toBe(2); // exactly the two seeded rows, unchanged
    expect(getTaxInputGeneration(db)).toBe(before + 1);
  });

  it("does NOT bump when the tombstone is LIVE-origin (:live) — the engine mints no close from it (2026-10-02 §2.3)", async () => {
    const acct = getIbkrAccount();
    const gone = seedSecurity("ZZGONE", 999222);
    hold(acct, gone, 0, "recon:closed-equity:g:live");
    watch(gone);
    const before = getTaxInputGeneration(db);
    const stub = async (): Promise<ParsedQuote[]> => [
      { conid: 999222, last: 10, bid: null, ask: null, ivUnderlying: null, hv30d: null, week52High: null, week52Low: null },
    ];
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-06-08", clock: MIDSESSION,
      fetchSnapshot: stub,
      fetchYields: async () => ({}),
    });
    expect(res.pricesWritten).toBe(1);
    expect(getTaxInputGeneration(db)).toBe(before);
  });
});

// ── After the 20:00 Eastern trade-date rollover (plan 2026-11-27, D6/D7) ──
// Mon 2026-12-07 is a trading day; 21:30 EST is after the rollover. The quote
// cache (security_quotes) is dated metadata, not a close: it still updates.
describe("fetchAndStoreQuotes after the trade-date rollover", () => {
  const ROLL_DAY = "2026-12-07";
  const AT_2130 = new Date("2026-12-08T02:30:00Z");
  const AT_1959 = new Date("2026-12-08T00:59:00Z");
  const AT_2001 = new Date("2026-12-08T01:01:00Z");
  const AT_1500 = new Date("2026-12-07T20:00:00Z");
  function clockSeq(...instants: Date[]): () => Date {
    let i = 0;
    return () => instants[Math.min(i++, instants.length - 1)];
  }
  const stub = async (): Promise<ParsedQuote[]> => [
    { conid: 265598, last: 30.5, bid: null, ask: null, ivUnderlying: 0.24, hv30d: 0.23, week52High: 40, week52Low: 20 },
  ];

  let sec: number;
  let before: unknown[];
  beforeEach(() => {
    const acct = getIbkrAccount();
    sec = seedSecurity("ZZQ", 265598);
    db.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key) VALUES (?, ?, 7, 140, ?, ?)",
    ).run(acct, sec, ROLL_DAY, `ibkr:pos:${sec}:${ROLL_DAY}`);
    db.prepare("INSERT INTO fx_rates (currency, usd_per_unit, as_of, source) VALUES ('KRW', 0.001, ?, 'ibkr_ledger')").run(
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
  function priceCount(): number {
    return (db.prepare("SELECT COUNT(*) AS c FROM prices WHERE date = ?").get(ROLL_DAY) as { c: number }).c;
  }

  it("at 21:30 writes no price but still caches the quote and names the rollover", async () => {
    const res = await fetchAndStoreQuotes(db, CFG, "lst", { fetchSnapshot: stub, fetchYields: async () => ({}), clock: () => AT_2130 });

    expect(res.skippedReason).toBe("after_trade_date_rollover");
    expect(res.pricesWritten).toBe(0);
    expect(priceCount()).toBe(0);
    expect(rows()).toEqual(before);
    expect(res.securitiesUpdated).toBe(1);
    expect(getSecurityQuote(db, sec)!.week52_high).toBe(40);
  });

  it("at 15:00 writes the price as before", async () => {
    const res = await fetchAndStoreQuotes(db, CFG, "lst", { fetchSnapshot: stub, fetchYields: async () => ({}), clock: () => AT_1500 });

    expect(res.skippedReason).toBeNull();
    expect(res.pricesWritten).toBe(1);
    expect(priceCount()).toBe(1);
  });

  it("re-checks right before the write: 19:59 at the start, 20:01 at the write stores no price", async () => {
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      fetchSnapshot: stub,
      fetchYields: async () => ({}),
      clock: clockSeq(AT_1959, AT_2001),
    });

    expect(res.skippedReason).toBe("after_trade_date_rollover");
    expect(res.pricesWritten).toBe(0);
    expect(priceCount()).toBe(0);
    expect(res.securitiesUpdated).toBe(1);
  });

  it("keeps the market_closed reason on a closed day", async () => {
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      asOfDate: "2026-12-05",
      fetchSnapshot: stub,
      fetchYields: async () => ({}),
      clock: () => AT_2130,
    });
    expect(res.skippedReason).toBe("market_closed");
    expect(res.pricesWritten).toBe(0);
  });
});
