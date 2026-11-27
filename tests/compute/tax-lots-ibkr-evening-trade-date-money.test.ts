/**
 * Review M7 (2026-11-27): the money effect of dating an evening IBKR fill on
 * its TRADE date, end to end (parser, import, lot engine, recompute summary).
 *   (a) the holding period runs from the trade date: `isLongTermHolding`
 *       needs a sale AFTER the anniversary of acquisition, so a sale on the
 *       anniversary of the trade date is short-term, and the day after is
 *       long-term (on the clock date the anniversary sale would have been
 *       long-term);
 *   (b) a sale stamped Dec 31 in the evening is booked to the next trading
 *       day and lands in the next tax year.
 * Synthetic statement: symbol TEST, placeholder account, small round figures.
 */
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { commitImport } from "@/lib/import/engine";
import { parseIbkrActivity } from "@/lib/import/parsers/ibkr-activity";
import { computeTaxLots, isLongTermHolding } from "@/lib/compute/tax-lots";
import { rehearseTaxLotRecompute } from "@/lib/compute/tax-lot-recompute-summary";

const HEADER =
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Account,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Realized P/L,MTM P/L,Code";

function statement(rows: string[]): string {
  return [
    "Statement,Header,Field Name,Field Value",
    "Statement,Data,BrokerName,Interactive Brokers LLC",
    "Statement,Data,Title,Activity Statement",
    'Statement,Data,Period,"December 1, 2026 - December 31, 2027"',
    'Statement,Data,WhenGenerated,"2027-12-31, 10:00:00 EST"',
    HEADER,
    ...rows,
  ].join("\n");
}

const buy = (stamp: string) => `Trades,Data,Order,Stocks,USD,U0000000,TEST,"${stamp}",10,100,100,-1000,0,1000,0,0,O`;
const sell = (stamp: string) => `Trades,Data,Order,Stocks,USD,U0000000,TEST,"${stamp}",-10,120,120,1200,0,-1000,200,0,C`;

function importRows(rows: string[]): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  commitImport(db, parseIbkrActivity(statement(rows), "test-activity.csv"));
  return db;
}

function sales(db: Database.Database) {
  return db
    .prepare(
      `SELECT l.acquisition_date AS acquired, x.sale_date AS sold, x.is_long_term AS longTerm,
              x.realized_gain_loss AS gain
         FROM tax_lot_sales x JOIN tax_lots l ON l.id = x.tax_lot_id ORDER BY x.id`,
    )
    .all() as Array<{ acquired: string; sold: string; longTerm: number; gain: number }>;
}

describe("M7 (a): the holding period runs from an evening buy's trade date", () => {
  // Monday 2026-12-07 22:30 Eastern: IBKR's trade date is Tuesday 2026-12-08.
  const EVENING_BUY = "2026-12-07, 22:30:00";

  it("a sale on the anniversary of the TRADE date is short-term", () => {
    const db = importRows([buy(EVENING_BUY), sell("2027-12-08, 10:00:00")]);
    computeTaxLots(db);
    expect(sales(db)).toEqual([{ acquired: "2026-12-08", sold: "2027-12-08", longTerm: 0, gain: 200 }]);
    // On the clock date the same sale would have been past the anniversary.
    expect(isLongTermHolding("2026-12-07", "2027-12-08")).toBe(true);
  });

  it("a sale the day after the anniversary of the trade date is long-term", () => {
    const db = importRows([buy(EVENING_BUY), sell("2027-12-09, 10:00:00")]);
    computeTaxLots(db);
    expect(sales(db)).toEqual([{ acquired: "2026-12-08", sold: "2027-12-09", longTerm: 1, gain: 200 }]);
  });
});

describe("M7 (b): a Dec 31 evening sale lands in the next tax year", () => {
  it("is booked to the first January session and reported under that year", () => {
    // Thursday 2026-12-31 21:00 Eastern; Friday 2027-01-01 is a closure, so the
    // trade date is Monday 2027-01-04.
    const db = importRows([buy("2026-06-01, 10:00:00"), sell("2026-12-31, 21:00:00")]);
    const sale = db
      .prepare("SELECT trade_date FROM transactions WHERE type = 'SELL'")
      .get() as { trade_date: string };
    expect(sale.trade_date).toBe("2027-01-04");

    const summary = rehearseTaxLotRecompute(db);
    const byYear = new Map(summary.years.map((y) => [y.taxYear, y]));
    expect(byYear.get(2027)?.realizedGainAfter).toBe(200);
    expect(byYear.get(2027)?.lotSalesAdded).toBe(1);
    expect(byYear.get(2026)?.realizedGainAfter ?? 0).toBe(0);
    expect(byYear.get(2026)?.lotSalesAdded ?? 0).toBe(0);
  });
});
