/**
 * The streaming Save dates each price by the session it describes
 * (2026-12-09), through the snapshot's own rule (`datedSnapshotPrices`):
 * the cached last is today's only inside today's regular session, the cached
 * close (the previous session's until about 20:15 Eastern) goes under the
 * previous trading day, the bid is never stored, and a foreign listing keeps
 * today's stamp. Mon 2026-12-07, EST (UTC-5); previous trading day Fri
 * 2026-12-04. Synthetic symbols only.
 */
import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { getQuoteCache, saveStreamingSnapshot, stopStreaming, type LiveQuote } from "@/lib/tws/streaming";

const MON = "2026-12-07";
const FRI = "2026-12-04";
/** An Eastern wall-clock time on Mon 2026-12-07. */
const at = (hhmm: string) => () =>
  new Date(`${MON}T${String(Number(hhmm.slice(0, 2)) + 5).padStart(2, "0")}:${hhmm.slice(3)}:00Z`);

let db: Database.Database;

beforeEach(() => {
  stopStreaming();
  getQuoteCache().clear();
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
});

function cache(symbol: string, q: Partial<LiveQuote>): number {
  const id = db
    .prepare("INSERT INTO securities (symbol, security_type) VALUES (?, 'Stock')")
    .run(symbol).lastInsertRowid as number;
  getQuoteCache().set(id, {
    securityId: id,
    symbol,
    last: null,
    bid: null,
    ask: null,
    close: null,
    change: null,
    changePercent: null,
    volume: null,
    timestamp: Date.now(),
    ...q,
  });
  return id;
}

function prices(): Array<{ security_id: number; date: string; close_price: number }> {
  return db
    .prepare("SELECT security_id, date, close_price FROM prices ORDER BY security_id, date")
    .all() as Array<{ security_id: number; date: string; close_price: number }>;
}

describe("saveStreamingSnapshot session dating", () => {
  it("mid-session: the close under Friday, the last under today (two rows)", () => {
    const id = cache("ZZA", { last: 51, close: 50, bid: 50.9 });
    expect(saveStreamingSnapshot(db, { clock: at("11:00") })).toEqual({ pricesSaved: 2, skippedReason: null });
    expect(prices()).toEqual([
      { security_id: id, date: FRI, close_price: 50 },
      { security_id: id, date: MON, close_price: 51 },
    ]);
  });

  it("after the close (before 20:00): only the close, under Friday; the after-hours last is not stored", () => {
    const id = cache("ZZB", { last: 53, close: 50 });
    expect(saveStreamingSnapshot(db, { clock: at("17:30") })).toEqual({ pricesSaved: 1, skippedReason: null });
    expect(prices()).toEqual([{ security_id: id, date: FRI, close_price: 50 }]);
  });

  it("before the open: only the close, under Friday", () => {
    const id = cache("ZZC", { last: 49, close: 50 });
    expect(saveStreamingSnapshot(db, { clock: at("08:00") }).pricesSaved).toBe(1);
    expect(prices()).toEqual([{ security_id: id, date: FRI, close_price: 50 }]);
  });

  it("the bid is never stored, even mid-session", () => {
    cache("ZZD", { bid: 10, ask: 10.1 });
    expect(saveStreamingSnapshot(db, { clock: at("11:00") }).pricesSaved).toBe(0);
    expect(prices()).toEqual([]);
  });

  it("a foreign listing keeps the snapshot's old rule: close first outside US hours, stamped today", () => {
    const id = cache("ZZK", { last: 1500, close: 1490, usdListing: false });
    expect(saveStreamingSnapshot(db, { clock: at("17:30") }).pricesSaved).toBe(1);
    expect(prices()).toEqual([{ security_id: id, date: MON, close_price: 1490 }]);
  });

  it("a quote with no listing flag reads as US dollars (the stream's default currency)", () => {
    const id = cache("ZZE", { last: 53, close: 50 });
    expect(getQuoteCache().get(id)?.usdListing).toBeUndefined();
    saveStreamingSnapshot(db, { clock: at("17:30") });
    expect(prices()).toEqual([{ security_id: id, date: FRI, close_price: 50 }]);
  });
});
