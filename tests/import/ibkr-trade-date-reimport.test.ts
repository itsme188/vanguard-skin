import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { commitImport, undoImport } from "@/lib/import/engine";
import { parseIbkrActivity } from "@/lib/import/parsers/ibkr-activity";
import { readIbkrExecutionTime } from "@/lib/import/ibkr-trade-direction";
import { backfillIbkrTradeDirection } from "@/lib/mutations/ibkr-trade-direction";

// Synthetic statement: symbol TEST, placeholder account, small round figures.
const CSV = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,BrokerName,Interactive Brokers LLC",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"December 1, 2026 - December 31, 2026"',
  'Statement,Data,WhenGenerated,"2026-12-31, 10:00:00 EST"',
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Account,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Realized P/L,MTM P/L,Code",
  'Trades,Data,Order,Stocks,USD,U0000000,TEST,"2026-12-07, 22:30:00",10,100,100,-1000,-1,1000,0,0,O',
].join("\n");

const KEY = "ibkr:trade:2026-12-07:TEST:10:-1000";

describe("IBKR evening fill: commit, re-import, undo, backfill", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
  });

  const storedRows = () =>
    db
      .prepare("SELECT trade_date, source_key, notes FROM transactions WHERE source_key LIKE 'ibkr:trade:%'")
      .all() as { trade_date: string; source_key: string; notes: string | null }[];

  it("stores the trade date, dedupes a re-import on the clock-date key, and undoes cleanly", () => {
    const first = commitImport(db, parseIbkrActivity(CSV, "test-activity.csv"));
    expect(first.newTransactions).toBe(1);
    const second = commitImport(db, parseIbkrActivity(CSV, "test-activity.csv"));
    expect(second.newTransactions).toBe(0);

    const rows = storedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].trade_date).toBe("2026-12-08");
    expect(rows[0].source_key).toBe(KEY);
    expect(readIbkrExecutionTime(rows[0].notes)).toBe("2026-12-07 22:30:00");

    undoImport(db, second.batchId);
    expect(storedRows()).toHaveLength(1);
    undoImport(db, first.batchId);
    expect(storedRows()).toHaveLength(0);
  });

  it("the direction backfill matches a legacy row still dated on the clock date", () => {
    const acct = (db.prepare("SELECT id FROM accounts WHERE name='IBKR'").get() as { id: number }).id;
    const sec = Number(db.prepare("INSERT INTO securities (symbol) VALUES ('TEST')").run().lastInsertRowid);
    const batch = Number(
      db
        .prepare("INSERT INTO import_batches (filename, source_type, record_count) VALUES ('test-activity.csv', 'ibkr-activity', 1)")
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO transactions (account_id, security_id, trade_date, type, quantity, price_per_share, amount, fees, source_key, import_batch_id)
       VALUES (?, ?, '2026-12-07', 'BUY', 10, 100, -1000, 1, ?, ?)`,
    ).run(acct, sec, KEY, batch);

    const parsed = parseIbkrActivity(CSV, "test-activity.csv").transactions;
    expect(parsed[0].tradeDate).toBe("2026-12-08");
    const report = backfillIbkrTradeDirection(db, batch, parsed, true);
    expect(report).toEqual({ matched: 1, changed: 1, unchanged: 0, refused: 0 });
    const row = db.prepare("SELECT trade_date, notes FROM transactions WHERE source_key=?").get(KEY) as {
      trade_date: string;
      notes: string;
    };
    // The backfill writes evidence only; the date is the repair's job.
    expect(row.trade_date).toBe("2026-12-07");
    expect(readIbkrExecutionTime(row.notes)).toBe("2026-12-07 22:30:00");
  });

  it("the direction backfill still refuses a stored date that is neither the clock nor the trade date", () => {
    const acct = (db.prepare("SELECT id FROM accounts WHERE name='IBKR'").get() as { id: number }).id;
    const sec = Number(db.prepare("INSERT INTO securities (symbol) VALUES ('TEST')").run().lastInsertRowid);
    const batch = Number(
      db
        .prepare("INSERT INTO import_batches (filename, source_type, record_count) VALUES ('test-activity.csv', 'ibkr-activity', 1)")
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO transactions (account_id, security_id, trade_date, type, quantity, price_per_share, amount, fees, source_key, import_batch_id)
       VALUES (?, ?, '2026-12-09', 'BUY', 10, 100, -1000, 1, ?, ?)`,
    ).run(acct, sec, KEY, batch);
    const parsed = parseIbkrActivity(CSV, "test-activity.csv").transactions;
    expect(backfillIbkrTradeDirection(db, batch, parsed, true).refused).toBe(1);
  });
});
