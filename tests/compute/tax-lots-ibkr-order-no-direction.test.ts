/**
 * Ruling R-F1 (2026-11-27, amends plan ruling D5): a trade with NO direction
 * evidence (no "IBKR trade direction:" note with open or close true) keeps
 * the engine's old same-date order, buys first and sells last, whatever
 * execution time it carries. Phases 1 and 2 of `ibkrTradeOrderKey` need
 * direction evidence. Every new IBKR Trades row carries an execution-time
 * line and the overnight repair adds it to stored rows, so without this rule
 * a no-code same-day sell-then-buy would turn a matched sale into an
 * unmatched one plus a phantom open lot.
 *
 * Synthetic ledger (symbol TEST, small round numbers), real lot engine.
 */
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { computeTaxLots } from "@/lib/compute/tax-lots";
import { ibkrExecutionTimeNote, ibkrTradeDirectionNote } from "@/lib/import/ibkr-trade-direction";
import { createPendingTestDb, seedSec, seedFill } from "../setup/pending-statement-fixtures";

const ACCT = 3;

function fill(db: Database.Database, sec: number, date: string, type: string, qty: number, price: number, notes: string | null): number {
  seedFill(db, ACCT, sec, date, type, qty, price);
  const id = Number((db.prepare("SELECT MAX(id) AS id FROM transactions").get() as { id: number }).id);
  db.prepare("UPDATE transactions SET notes = ? WHERE id = ?").run(notes, id);
  return id;
}

interface Outcome {
  sales: number;
  gain: number;
  openLots: number;
  unmatchedWarning: boolean;
}

function outcome(db: Database.Database): Outcome {
  const result = computeTaxLots(db);
  const sales = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(realized_gain_loss), 0) AS g FROM tax_lot_sales").get() as {
    n: number;
    g: number;
  };
  const open = db.prepare("SELECT COUNT(*) AS n FROM tax_lots WHERE quantity_remaining > 1e-9").get() as { n: number };
  return {
    sales: sales.n,
    gain: Math.round(sales.g * 100) / 100,
    openLots: open.n,
    unmatchedWarning: result.replayWarnings.some((w) => /unmatched closing quantity/i.test(w)),
  };
}

/** Same-day SELL 10 at 10:00 then BUY 10 at 11:00 on a flat book. */
function sellThenBuy(sellNotes: string | null, buyNotes: string | null): Outcome {
  const db = createPendingTestDb();
  const sec = seedSec(db, "TEST");
  fill(db, sec, "2026-12-08", "SELL", 10, 12, sellNotes);
  fill(db, sec, "2026-12-08", "BUY", 10, 11, buyNotes);
  return outcome(db);
}

describe("R-F1: no direction evidence keeps buys first and sells last", () => {
  it("the review's probe: a no-code sell-then-buy with execution-time lines still matches", () => {
    const noTime = sellThenBuy(null, null);
    expect(noTime).toEqual({ sales: 1, gain: 10, openLots: 0, unmatchedWarning: false });

    const lineOnly = sellThenBuy(
      ibkrExecutionTimeNote("2026-12-08, 10:00:00")!,
      ibkrExecutionTimeNote("2026-12-08, 11:00:00")!,
    );
    expect(lineOnly).toEqual(noTime);
  });

  it("a rolled evening execution-time line on a no-code row orders exactly as no time", () => {
    // Monday 22:30 sell booked to Tuesday, Tuesday 11:00 buy: with no direction
    // evidence the stamps are ignored, so the buy still goes first.
    const lineOnly = sellThenBuy(
      ibkrExecutionTimeNote("2026-12-07, 22:30:00")!,
      ibkrExecutionTimeNote("2026-12-08, 11:00:00")!,
    );
    expect(lineOnly).toEqual(sellThenBuy(null, null));
  });

  it("with direction evidence the same rows replay in broker-time order (D5 unchanged)", () => {
    const withCodes = sellThenBuy(
      ibkrTradeDirectionNote("C", "2026-12-08, 10:00:00")!,
      ibkrTradeDirectionNote("O", "2026-12-08, 11:00:00")!,
    );
    expect(withCodes.sales).toBe(0);
    expect(withCodes.openLots).toBe(1);
    expect(withCodes.unmatchedWarning).toBe(true);
  });

  it("a directed evening sale booked to this date still replays before that date's timed buy", () => {
    const db = createPendingTestDb();
    const sec = seedSec(db, "TEST");
    fill(db, sec, "2026-12-01", "BUY", 10, 10, null);
    const sale = fill(db, sec, "2026-12-08", "SELL", 10, 12, ibkrTradeDirectionNote("C", "2026-12-07, 22:30:00")!);
    fill(db, sec, "2026-12-08", "BUY", 5, 11, ibkrTradeDirectionNote("O", "2026-12-08, 11:00:00")!);
    computeTaxLots(db);
    const acquired = db
      .prepare(`SELECT l.acquisition_date AS d FROM tax_lot_sales x JOIN tax_lots l ON l.id = x.tax_lot_id
                WHERE x.sale_transaction_id = ?`)
      .all(sale) as Array<{ d: string }>;
    expect(acquired.map((r) => r.d)).toEqual(["2026-12-01"]);
  });
});
