/**
 * The TWS one-session-behind repair (docs/DECISIONS.md 2026-12-08) replaces a
 * row only when it equals the PREVIOUS session's bar close and differs from
 * its own day's. Synthetic prices only.
 */
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import {
  applyTwsPriceSessionLagRepair,
  formatTwsPriceSessionLagReport,
  planTwsPriceSessionLagRepair,
} from "@/lib/repair/tws-price-session-lag";

const TODAY = "2026-12-09";
let db: Database.Database;

function security(symbol: string, currency = "USD"): number {
  return Number(
    db.prepare("INSERT INTO securities (symbol, security_type, currency) VALUES (?, 'Stock', ?)").run(symbol, currency)
      .lastInsertRowid,
  );
}
function bar(sid: number, date: string, close: number) {
  db.prepare(
    "INSERT INTO ohlcv_bars (security_id, bar_date, bar_size, open, high, low, close) VALUES (?, ?, '1 day', ?, ?, ?, ?)",
  ).run(sid, date, close, close + 1, close - 1, close);
}
function price(sid: number, date: string, close: number, source = "tws"): number {
  return Number(
    db.prepare("INSERT INTO prices (security_id, date, close_price, source) VALUES (?, ?, ?, ?)").run(sid, date, close, source)
      .lastInsertRowid,
  );
}
const stored = (id: number) => (db.prepare("SELECT close_price FROM prices WHERE id = ?").get(id) as { close_price: number }).close_price;

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
});

describe("planTwsPriceSessionLagRepair", () => {
  it("repairs a row holding the previous session's close, across a weekend", () => {
    const s = security("AAA");
    bar(s, "2026-12-04", 100); // Friday
    bar(s, "2026-12-07", 105); // Monday
    const id = price(s, "2026-12-07", 100);
    const plan = planTwsPriceSessionLagRepair(db, { today: TODAY });
    expect(plan.counts.repair).toBe(1);
    expect(plan.items).toEqual([{ priceId: id, securityId: s, date: "2026-12-07", oldPrice: 100, newPrice: 105 }]);
    expect(applyTwsPriceSessionLagRepair(db, plan)).toEqual({ updated: 1, skippedChanged: 0 });
    expect(stored(id)).toBe(105);
  });

  it("treats a float-noise copy of the previous close as the same close", () => {
    const s = security("AAA");
    bar(s, "2026-12-04", 359.49);
    bar(s, "2026-12-07", 355.01);
    price(s, "2026-12-07", 359.48999);
    expect(planTwsPriceSessionLagRepair(db, { today: TODAY }).counts.repair).toBe(1);
  });

  it("leaves a half-cent midpoint, an intraday mark and a correct row alone", () => {
    const s = security("AAA");
    bar(s, "2026-12-03", 10);
    bar(s, "2026-12-04", 11.97);
    bar(s, "2026-12-07", 11.7);
    bar(s, "2026-12-08", 12);
    price(s, "2026-12-07", 11.975); // midpoint near the previous close
    price(s, "2026-12-08", 11.85); // intraday mark
    price(s, "2026-12-04", 11.97); // own close
    const plan = planTwsPriceSessionLagRepair(db, { today: TODAY });
    expect(plan.counts).toMatchObject({ repair: 0, near_previous_close: 1, other_value: 1, matches_own_close: 1 });
  });

  it("never touches today's row, a non-USD row, a statement row or a row without both bars", () => {
    const usd = security("AAA");
    const krw = security("BBB", "KRW");
    for (const sid of [usd, krw]) {
      bar(sid, "2026-12-07", 100);
      bar(sid, "2026-12-08", 105);
    }
    price(usd, TODAY, 105); // today: no own bar is ever stored, and the row is live
    price(krw, "2026-12-08", 100);
    price(usd, "2026-12-08", 100, "canonical");
    const lone = security("CCC");
    bar(lone, "2026-12-08", 50);
    price(lone, "2026-12-08", 49);
    const plan = planTwsPriceSessionLagRepair(db, { today: TODAY });
    expect(plan.counts).toMatchObject({ repair: 0, today_or_later: 1, not_usd: 1, no_previous_bar: 1 });
    expect(plan.scanned).toBe(3);
  });

  it("skips a row dated before a later split (bars are restated, the row is not)", () => {
    const s = security("AAA");
    bar(s, "2026-12-04", 50);
    bar(s, "2026-12-07", 52);
    price(s, "2026-12-07", 50);
    db.prepare(
      "INSERT INTO corporate_actions (security_id, action_type, effective_date, ratio_numerator, source) VALUES (?, 'SPLIT', '2026-12-08', 2, 'import')",
    ).run(s);
    expect(planTwsPriceSessionLagRepair(db, { today: TODAY }).counts).toMatchObject({ repair: 0, split_after_date: 1 });
  });

  it("apply leaves a row a sync rewrote after the plan", () => {
    const s = security("AAA");
    bar(s, "2026-12-04", 100);
    bar(s, "2026-12-07", 105);
    const id = price(s, "2026-12-07", 100);
    const plan = planTwsPriceSessionLagRepair(db, { today: TODAY });
    db.prepare("UPDATE prices SET close_price = 104.5 WHERE id = ?").run(id);
    expect(applyTwsPriceSessionLagRepair(db, plan)).toEqual({ updated: 0, skippedChanged: 1 });
    expect(stored(id)).toBe(104.5);
  });

  it("reports counts without prices or symbols unless asked for ids", () => {
    const s = security("ZZZ");
    bar(s, "2026-12-04", 123.45);
    bar(s, "2026-12-07", 125.5);
    price(s, "2026-12-07", 123.45);
    const text = formatTwsPriceSessionLagReport(planTwsPriceSessionLagRepair(db, { today: TODAY })).join("\n");
    expect(text).toContain("repair: 1");
    expect(text).not.toContain("ZZZ");
    expect(text).not.toContain("123.45");
  });
});
