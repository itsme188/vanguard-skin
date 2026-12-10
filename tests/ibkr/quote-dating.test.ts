/**
 * IBKR Web API prices are dated by the session they describe (2026-12-09):
 * the pure rule (lib/ibkr/quote-dating.ts), the parser keeping IBKR's C/H
 * marker, and both writers in lib/ibkr/refresh.ts. Synthetic symbols only.
 *
 * Days: Mon 2026-12-07 (previous trading day Fri 2026-12-04); Mon
 * 2026-12-28 (previous trading day Thu 2026-12-24, Christmas closed);
 * Fri 2026-11-27 closes early at 13:00. December is EST (UTC-5).
 */
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { datedWebApiLastPrice, webApiMarkIsToday } from "@/lib/ibkr/quote-dating";
import { parseSnapshotRow, type ParsedQuote } from "@/lib/ibkr/market-data";
import { fetchAndStoreQuotes, writeIbkrHoldings } from "@/lib/ibkr/refresh";
import type { IbkrOAuthConfig } from "@/lib/ibkr/oauth-client";
import type { MappedPosition } from "@/lib/ibkr/map-positions";

const MON = "2026-12-07";
const FRI = "2026-12-04";
const usd = (nowEt: string, today = MON) => ({ today, nowEt, usdListing: true });

describe("datedWebApiLastPrice (pure)", () => {
  it("a trade is today's price only inside the regular session", () => {
    expect(datedWebApiLastPrice({ last: 10, lastMarker: null }, usd("09:30"))).toEqual([{ date: MON, price: 10 }]);
    expect(datedWebApiLastPrice({ last: 10, lastMarker: null }, usd("15:59"))).toEqual([{ date: MON, price: 10 }]);
    // Pre-market and after-hours prints are never stored.
    expect(datedWebApiLastPrice({ last: 10, lastMarker: null }, usd("08:00"))).toEqual([]);
    expect(datedWebApiLastPrice({ last: 10, lastMarker: null }, usd("16:00"))).toEqual([]);
    expect(datedWebApiLastPrice({ last: 10, lastMarker: null }, usd("19:30"))).toEqual([]);
    // An absent marker (an older caller) reads as a trade.
    expect(datedWebApiLastPrice({ last: 10 }, usd("11:00"))).toEqual([{ date: MON, price: 10 }]);
  });

  it("an early-close day ends the session at its own close", () => {
    expect(datedWebApiLastPrice({ last: 10, lastMarker: null }, usd("12:59", "2026-11-27"))).toEqual([
      { date: "2026-11-27", price: 10 },
    ]);
    expect(datedWebApiLastPrice({ last: 10, lastMarker: null }, usd("14:00", "2026-11-27"))).toEqual([]);
  });

  it("a C (prior close) goes under the previous trading day before the open and during the session", () => {
    expect(datedWebApiLastPrice({ last: 8.01, lastMarker: "C" }, usd("07:00"))).toEqual([{ date: FRI, price: 8.01 }]);
    expect(datedWebApiLastPrice({ last: 8.01, lastMarker: "C" }, usd("11:00"))).toEqual([{ date: FRI, price: 8.01 }]);
    // Across a holiday: Monday after Christmas reads Christmas Eve's close.
    expect(datedWebApiLastPrice({ last: 8.01, lastMarker: "C" }, usd("11:00", "2026-12-28"))).toEqual([
      { date: "2026-12-24", price: 8.01 },
    ]);
  });

  it("a C after the close is not stored (its roll time is unchecked for the Web API)", () => {
    expect(datedWebApiLastPrice({ last: 8.01, lastMarker: "C" }, usd("16:30"))).toEqual([]);
    expect(datedWebApiLastPrice({ last: 8.01, lastMarker: "C" }, usd("13:30", "2026-11-27"))).toEqual([]);
  });

  it("a halted price is never stored for a US-dollar listing", () => {
    expect(datedWebApiLastPrice({ last: 12.5, lastMarker: "H" }, usd("11:00"))).toEqual([]);
  });

  it("a foreign listing keeps today's stamp at any hour", () => {
    const krw = { today: MON, nowEt: "19:00", usdListing: false };
    expect(datedWebApiLastPrice({ last: 1500, lastMarker: null }, krw)).toEqual([{ date: MON, price: 1500 }]);
    expect(datedWebApiLastPrice({ last: 1500, lastMarker: "C" }, krw)).toEqual([{ date: MON, price: 1500 }]);
  });

  it("no price, a zero or a negative stores nothing", () => {
    expect(datedWebApiLastPrice({ last: null, lastMarker: null }, usd("11:00"))).toEqual([]);
    expect(datedWebApiLastPrice({ last: 0, lastMarker: null }, usd("11:00"))).toEqual([]);
    expect(datedWebApiLastPrice({ last: -1, lastMarker: "C" }, usd("11:00"))).toEqual([]);
  });

  it("webApiMarkIsToday: inside the session for US dollars, always for a foreign listing", () => {
    expect(webApiMarkIsToday(usd("10:00"))).toBe(true);
    expect(webApiMarkIsToday(usd("17:00"))).toBe(false);
    expect(webApiMarkIsToday(usd("08:00"))).toBe(false);
    expect(webApiMarkIsToday({ today: MON, nowEt: "17:00", usdListing: false })).toBe(true);
  });
});

describe("parseSnapshotRow keeps the field-31 marker", () => {
  it("C, H or none, with the number unchanged", () => {
    expect(parseSnapshotRow({ conid: 1, "31": "C8.01" })).toMatchObject({ last: 8.01, lastMarker: "C" });
    expect(parseSnapshotRow({ conid: 1, "31": "H12.5" })).toMatchObject({ last: 12.5, lastMarker: "H" });
    expect(parseSnapshotRow({ conid: 1, "31": "46.02" })).toMatchObject({ last: 46.02, lastMarker: null });
    expect(parseSnapshotRow({ conid: 1, "31": 46.02 })).toMatchObject({ last: 46.02, lastMarker: null });
    expect(parseSnapshotRow({ conid: 1 })).toMatchObject({ last: null, lastMarker: null });
  });
});

// ── The writers ────────────────────────────────────────────────────────

let db: Database.Database;
const CFG = {} as IbkrOAuthConfig;
/** An Eastern wall-clock time on Mon 2026-12-07 (EST, UTC-5). */
const at = (hhmm: string) => () => new Date(`${MON}T${String(Number(hhmm.slice(0, 2)) + 5).padStart(2, "0")}:${hhmm.slice(3)}:00Z`);

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
});

function ibkrAccount(): number {
  return (db.prepare("SELECT id FROM accounts WHERE name = 'IBKR'").get() as { id: number }).id;
}

function seed(symbol: string, conid: number, type: string, currency = "USD"): number {
  const id = db
    .prepare("INSERT INTO securities (symbol, name, security_type, currency, ib_con_id) VALUES (?, ?, ?, ?, ?)")
    .run(symbol, symbol, type, currency, conid).lastInsertRowid as number;
  db.prepare(
    "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, 1, '2026-12-01', ?)",
  ).run(ibkrAccount(), id, `tws-x-${id}`);
  return id;
}

function prices(): Array<{ security_id: number; date: string; close_price: number }> {
  return db
    .prepare("SELECT security_id, date, close_price FROM prices ORDER BY security_id, date")
    .all() as Array<{ security_id: number; date: string; close_price: number }>;
}

describe("fetchAndStoreQuotes dates each last price by its session", () => {
  function quotes(rows: ParsedQuote[]) {
    return async () => rows;
  }
  const q = (conid: number, last: number, lastMarker: "C" | "H" | null): ParsedQuote => ({
    conid,
    last,
    lastMarker,
    bid: null,
    ask: null,
    ivUnderlying: null,
    hv30d: null,
    week52High: null,
    week52Low: null,
  });

  it("mid-session: a trade under today, an untraded option's C under the previous trading day", async () => {
    const stk = seed("ZZSTK", 501, "Stock");
    const opt = seed("ZZOPT", 502, "Option");
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      fetchSnapshot: quotes([q(501, 20, null), q(502, 3.5, "C")]),
      fetchYields: async () => ({}),
      clock: at("11:00"),
    });
    expect(res.pricesWritten).toBe(2);
    expect(prices()).toEqual([
      { security_id: stk, date: MON, close_price: 20 },
      { security_id: opt, date: FRI, close_price: 3.5 },
    ]);
  });

  it("before the open: the C close is stored under Friday, a pre-market trade is not stored", async () => {
    const a = seed("ZZPRE", 511, "Stock");
    const b = seed("ZZCLS", 512, "Stock");
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      fetchSnapshot: quotes([q(511, 21, null), q(512, 30, "C")]),
      fetchYields: async () => ({}),
      clock: at("08:00"),
    });
    expect(res.pricesWritten).toBe(1);
    expect(prices()).toEqual([{ security_id: b, date: FRI, close_price: 30 }]);
    expect(prices().some((p) => p.security_id === a)).toBe(false);
  });

  it("after the close: nothing for US-dollar listings; a foreign listing keeps today's stamp", async () => {
    seed("ZZAH", 521, "Stock");
    seed("ZZAHC", 522, "Option");
    const krw = seed("ZZKRW", 523, "Stock", "KRW");
    const res = await fetchAndStoreQuotes(db, CFG, "lst", {
      fetchSnapshot: quotes([q(521, 22, null), q(522, 4, "C"), q(523, 1500, null)]),
      fetchYields: async () => ({}),
      clock: at("17:00"),
    });
    expect(res.pricesWritten).toBe(1);
    expect(prices()).toEqual([{ security_id: krw, date: MON, close_price: 1500 }]);
  });
});

describe("writeIbkrHoldings stores the position mark under today only inside the session", () => {
  function position(symbol: string, mktPrice: number, currency = "USD"): MappedPosition {
    return {
      symbol,
      securityType: "Stock",
      assetClass: "STK",
      conid: 700 + symbol.length,
      quantity: 10,
      avgCost: 1,
      costBasis: 10,
      mktPrice,
      mktValue: 10 * mktPrice,
      currency,
    };
  }
  const snapshot = (positions: MappedPosition[]) => ({ accountCode: "U1", netLiq: 1000, cash: 0, positions });

  it("mid-session: holdings and the mark are both written under today", () => {
    const res = writeIbkrHoldings(db, snapshot([position("ZZM", 40)]), { clock: at("11:00") });
    expect(res.positionsWritten).toBe(1);
    expect(res.pricesWritten).toBe(1);
    expect(prices().map((p) => [p.date, p.close_price])).toEqual([[MON, 40]]);
  });

  it("after the close: holdings are written, the US-dollar mark is not; a foreign mark still is", () => {
    const res = writeIbkrHoldings(db, snapshot([position("ZZM", 40), position("ZZK", 1500, "KRW")]), {
      clock: at("17:00"),
    });
    expect(res.positionsWritten).toBe(2);
    expect(res.pricesWritten).toBe(1);
    const krwId = (db.prepare("SELECT id FROM securities WHERE symbol = 'ZZK'").get() as { id: number }).id;
    expect(prices()).toEqual([{ security_id: krwId, date: MON, close_price: 1500 }]);
    const held = db.prepare("SELECT COUNT(*) AS c FROM holdings WHERE as_of_date = ?").get(MON) as { c: number };
    expect(held.c).toBe(2);
  });

  it("before the open: no US-dollar mark is stored", () => {
    const res = writeIbkrHoldings(db, snapshot([position("ZZM", 40)]), { clock: at("08:00") });
    expect(res.positionsWritten).toBe(1);
    expect(res.pricesWritten).toBe(0);
    expect(prices()).toEqual([]);
  });
});
