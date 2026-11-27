import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { commitImport } from "@/lib/import/engine";
import { parseIbkrActivity } from "@/lib/import/parsers/ibkr-activity";
import { readIbkrExecutionTime, readIbkrTradeDirection } from "@/lib/import/ibkr-trade-direction";
import { getTaxInputGeneration } from "@/lib/compute/tax-convention";
import {
  applyIbkrTradeDateRepair,
  formatIbkrTradeDateRepairReport,
  planIbkrTradeDateRepair,
} from "@/lib/repair/ibkr-overnight-trade-dates";

// Synthetic statement: symbol TEST, placeholder account, small round figures.
const FILENAME = "test-activity.csv";
const HEADER =
  "Trades,Header,DataDiscriminator,Asset Category,Currency,Account,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Realized P/L,MTM P/L,Code";
const CSV = [
  "Statement,Header,Field Name,Field Value",
  "Statement,Data,BrokerName,Interactive Brokers LLC",
  "Statement,Data,Title,Activity Statement",
  'Statement,Data,Period,"November 1, 2026 - December 31, 2026"',
  'Statement,Data,WhenGenerated,"2026-12-31, 10:00:00 EST"',
  HEADER,
  // Evening fill: clock Dec 7, trade date Dec 8.
  'Trades,Data,Order,Stocks,USD,U0000000,TEST,"2026-12-07, 22:30:00",10,100,100,-1000,-1,1000,0,0,O',
  // Month-crosser: clock Nov 30, trade date Dec 1.
  'Trades,Data,Order,Stocks,USD,U0000000,TEST,"2026-11-30, 21:30:00",5,100,100,-500,-1,500,0,0,O',
  // Regular session: nothing to do.
  'Trades,Data,Order,Stocks,USD,U0000000,TEST,"2026-12-09, 15:00:00",-5,104,104,520,-1,-500,20,0,C',
  // Evening fill whose stored date will be set to neither clock nor trade date.
  'Trades,Data,Order,Stocks,USD,U0000000,TEST,"2026-12-10, 22:00:00",3,100,100,-300,-1,300,0,0,O',
  // Out of scope: a non-USD stock in the evening keeps its clock date.
  'Trades,Data,Order,Stocks,CAD,U0000000,TESTC,"2026-12-10, 22:15:00",2,50,50,-100,-1,100,0,0,O',
  // Calendar not covered: a 2027-12-31 evening roll is past the holiday calendar.
  'Trades,Data,Order,Stocks,USD,U0000000,TEST,"2027-12-31, 21:00:00",1,100,100,-100,-1,100,0,0,O',
  // Unreadable stamp (no seconds): the parser keeps the printed date unchecked.
  'Trades,Data,Order,Stocks,USD,U0000000,TEST,"2026-12-08, 9:30",4,100,100,-400,-1,400,0,0,O',
].join("\n");

const KEY_EVENING = "ibkr:trade:2026-12-07:TEST:10:-1000";
const KEY_MONTH = "ibkr:trade:2026-11-30:TEST:5:-500";
const KEY_DAY = "ibkr:trade:2026-12-09:TEST:-5:520";
const KEY_MISMATCH = "ibkr:trade:2026-12-10:TEST:3:-300";
const KEY_OUT = "ibkr:trade:2026-12-10:TESTC:2:-100";
const KEY_UNCOVERED = "ibkr:trade:2027-12-31:TEST:1:-100";
const KEY_UNREADABLE = "ibkr:trade:2026-12-08:TEST:4:-400";
const DIRECTION_PREFIX = "IBKR trade direction: ";

/** Notes as a pre-Task-2 row carries them: the direction line only. */
const directionOnly = (notes: string | null) =>
  (notes ?? "").split("\n").filter((l) => l.startsWith(DIRECTION_PREFIX)).join("\n");

type Row = {
  id: number;
  trade_date: string;
  source_key: string;
  quantity: number;
  amount: number;
  notes: string | null;
};

describe("repair of stored IBKR evening trade dates", () => {
  let db: Database.Database;
  let batchId: number;

  const row = (key: string) =>
    db
      .prepare("SELECT id, trade_date, source_key, quantity, amount, notes FROM transactions WHERE source_key=?")
      .get(key) as Row;
  const allTradeRows = () =>
    db
      .prepare(
        "SELECT id, trade_date, source_key, quantity, amount, notes FROM transactions WHERE source_key LIKE 'ibkr:trade:%' ORDER BY id",
      )
      .all() as Row[];
  const statements = () => [
    { batchId, filename: FILENAME, parsed: parseIbkrActivity(CSV, FILENAME).transactions },
  ];

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    const result = commitImport(db, parseIbkrActivity(CSV, FILENAME));
    batchId = result.batchId;
    // Simulate rows imported before the trade-date rule: every Trades row
    // dated on the clock date carried in its source key.
    db.prepare(
      "UPDATE transactions SET trade_date = substr(source_key, 12, 10) WHERE source_key LIKE 'ibkr:trade:%'",
    ).run();
    db.prepare("UPDATE transactions SET trade_date='2026-12-14' WHERE source_key=?").run(KEY_MISMATCH);
  });

  it("plans the evening row from the clock date to the trade date, and flags a month-crosser", () => {
    const plan = planIbkrTradeDateRepair(db, statements());
    const evening = plan.changes.find((c) => c.sourceKey === KEY_EVENING);
    expect(evening).toMatchObject({
      id: row(KEY_EVENING).id,
      batchId,
      symbol: "TEST",
      quantity: 10,
      amount: -1000,
      from: "2026-12-07",
      to: "2026-12-08",
      crossesMonth: false,
    });
    const month = plan.changes.find((c) => c.sourceKey === KEY_MONTH);
    expect(month).toMatchObject({ from: "2026-11-30", to: "2026-12-01", crossesMonth: true });
    expect(plan.changes.map((c) => c.sourceKey).sort()).toEqual([KEY_MONTH, KEY_EVENING].sort());
  });

  it("a legacy row with a 15:00 stamp and a direction-note time plans nothing (R-T4a)", () => {
    const day = row(KEY_DAY);
    const legacyNotes = directionOnly(day.notes);
    expect(readIbkrTradeDirection(legacyNotes)?.time).toBe("2026-12-09 15:00:00");
    expect(legacyNotes).not.toContain("IBKR execution time:");
    db.prepare("UPDATE transactions SET notes=? WHERE id=?").run(legacyNotes, day.id);

    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.changes.some((c) => c.id === day.id)).toBe(false);
    expect(plan.unexplained.some((u) => u.id === day.id)).toBe(false);
  });

  it("a row that keeps its date and already has the execution-time line plans nothing", () => {
    const plan = planIbkrTradeDateRepair(db, statements());
    const id = row(KEY_DAY).id;
    expect(plan.changes.some((c) => c.id === id)).toBe(false);
    expect(plan.unexplained.some((u) => u.id === id)).toBe(false);
  });

  it("lists a row whose statement stamp cannot be read", () => {
    const unreadable = row(KEY_UNREADABLE);
    expect(unreadable.trade_date).toBe("2026-12-08");
    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.unexplained).toContainEqual({ id: unreadable.id, reason: "unreadable_stamp" });
    expect(plan.changes.some((c) => c.id === unreadable.id)).toBe(false);
  });

  it("refuses a statement whose filename is not the batch's", () => {
    const parsed = parseIbkrActivity(CSV, FILENAME).transactions;
    expect(() => planIbkrTradeDateRepair(db, [{ batchId, filename: "other.csv", parsed }])).toThrow(
      /filename does not match/,
    );
  });

  it("adds the execution-time line to a re-dated legacy row and keeps its direction line", () => {
    const legacy = row(KEY_EVENING);
    const legacyNotes = directionOnly(legacy.notes);
    expect(legacyNotes).not.toBe("");
    db.prepare("UPDATE transactions SET notes=? WHERE id=?").run(legacyNotes, legacy.id);

    const change = planIbkrTradeDateRepair(db, statements()).changes.find((c) => c.id === legacy.id);
    expect(change).toMatchObject({ from: "2026-12-07", to: "2026-12-08", notesBefore: legacyNotes });
    expect(change?.notesAfter).toContain("IBKR execution time: 2026-12-07 22:30:00");
    expect(readIbkrTradeDirection(change?.notesAfter)).toEqual(readIbkrTradeDirection(legacyNotes));
    expect(readIbkrExecutionTime(change?.notesAfter)).toBe("2026-12-07 22:30:00");
  });

  it("a daytime row with no direction note and no line gets a line-only change (R-T4a)", () => {
    const day = row(KEY_DAY);
    db.prepare("UPDATE transactions SET notes=NULL WHERE id=?").run(day.id);
    const change = planIbkrTradeDateRepair(db, statements()).changes.find((c) => c.id === day.id);
    expect(change).toMatchObject({ from: "2026-12-09", to: "2026-12-09", notesBefore: null, crossesMonth: false });
    expect(readIbkrExecutionTime(change?.notesAfter)).toBe("2026-12-09 15:00:00");
  });

  it("lists a stored row with no matching statement row and a stored date that is neither date", () => {
    const acct = (db.prepare("SELECT account_id FROM transactions WHERE source_key=?").get(KEY_EVENING) as {
      account_id: number;
    }).account_id;
    const sec = (db.prepare("SELECT security_id FROM transactions WHERE source_key=?").get(KEY_EVENING) as {
      security_id: number;
    }).security_id;
    const orphan = Number(
      db
        .prepare(
          `INSERT INTO transactions (account_id, security_id, trade_date, type, quantity, price_per_share, amount, fees, source_key, import_batch_id)
           VALUES (?, ?, '2026-12-11', 'BUY', 7, 100, -700, 1, 'ibkr:trade:2026-12-11:TEST:7:-700', ?)`,
        )
        .run(acct, sec, batchId).lastInsertRowid,
    );
    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.unexplained).toContainEqual({ id: orphan, reason: "no_statement_row" });
    expect(plan.unexplained).toContainEqual({ id: row(KEY_MISMATCH).id, reason: "date_mismatch" });
    expect(plan.changes.some((c) => c.id === orphan || c.id === row(KEY_MISMATCH).id)).toBe(false);
  });

  it("a matched key whose quantity differs from the statement is not explained", () => {
    const evening = row(KEY_EVENING);
    db.prepare("UPDATE transactions SET quantity=11 WHERE id=?").run(evening.id);
    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.unexplained).toContainEqual({ id: evening.id, reason: "no_statement_row" });
    expect(plan.changes.some((c) => c.id === evening.id)).toBe(false);
  });

  it("lists an out-of-scope evening fill and an uncovered roll, and leaves both alone", () => {
    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.unexplained).toContainEqual({ id: row(KEY_OUT).id, reason: "out_of_scope" });
    expect(plan.unexplained).toContainEqual({ id: row(KEY_UNCOVERED).id, reason: "calendar_not_covered" });
    expect(plan.changes.some((c) => c.id === row(KEY_OUT).id || c.id === row(KEY_UNCOVERED).id)).toBe(false);
  });

  it("apply re-dates rows, keeps identities, bumps the generation once, and a second plan is empty", () => {
    const before = new Map(allTradeRows().map((r) => [r.id, r]));
    const genBefore = getTaxInputGeneration(db);
    const plan = planIbkrTradeDateRepair(db, statements());
    const result = applyIbkrTradeDateRepair(db, plan);
    expect(result.updated).toBe(2);
    expect(result.taxInputGeneration).toBe(genBefore + 1);
    expect(getTaxInputGeneration(db)).toBe(genBefore + 1);

    for (const after of allTradeRows()) {
      const was = before.get(after.id)!;
      expect(after.source_key).toBe(was.source_key);
      expect(after.quantity).toBe(was.quantity);
      expect(after.amount).toBe(was.amount);
    }
    expect(row(KEY_EVENING).trade_date).toBe("2026-12-08");
    expect(row(KEY_MONTH).trade_date).toBe("2026-12-01");
    expect(row(KEY_DAY).trade_date).toBe("2026-12-09");

    const second = planIbkrTradeDateRepair(db, statements());
    expect(second.changes).toEqual([]);
    const again = applyIbkrTradeDateRepair(db, second);
    expect(again).toEqual({ updated: 0, taxInputGeneration: null });
    expect(getTaxInputGeneration(db)).toBe(genBefore + 1);
  });

  it("refuses the whole apply when a planned row's notes changed after the plan", () => {
    const plan = planIbkrTradeDateRepair(db, statements());
    const genBefore = getTaxInputGeneration(db);
    const snapshot = allTradeRows();
    const target = plan.changes[plan.changes.length - 1];
    db.prepare("UPDATE transactions SET notes=? WHERE id=?").run("edited by hand", target.id);
    const edited = allTradeRows();

    expect(() => applyIbkrTradeDateRepair(db, plan)).toThrow();
    expect(allTradeRows()).toEqual(edited);
    expect(edited.filter((r, i) => r.trade_date !== snapshot[i].trade_date)).toEqual([]);
    expect(getTaxInputGeneration(db)).toBe(genBefore);
  });

  it("lists a saved round trip on a re-dated row's security and old date, and never writes it", () => {
    const evening = db
      .prepare("SELECT account_id, security_id FROM transactions WHERE source_key=?")
      .get(KEY_EVENING) as { account_id: number; security_id: number };
    const review = Number(
      db
        .prepare(
          `INSERT INTO trade_reviews (account_id, period_start, period_end, total_trades, winning_trades, losing_trades,
             win_rate, total_realized_pnl, review_markdown)
           VALUES (?, '2026-12-01', '2026-12-31', 1, 1, 0, 1, 20, 'synthetic')`,
        )
        .run(evening.account_id).lastInsertRowid,
    );
    const insertTrip = db.prepare(
      `INSERT INTO trade_roundtrips (review_id, account_id, security_id, symbol, entry_date, entry_price, entry_quantity,
         entry_cost, exit_date, exit_price, exit_quantity, exit_proceeds, holding_days, realized_pnl, return_pct)
       VALUES (?, ?, ?, 'TEST', ?, 100, 5, 500, ?, 104, 5, 520, 2, 20, 4)`,
    );
    const hit = Number(
      insertTrip.run(review, evening.account_id, evening.security_id, "2026-12-07", "2026-12-09").lastInsertRowid,
    );
    // Same security, dates no re-dated row had: not affected.
    insertTrip.run(review, evening.account_id, evening.security_id, "2026-12-02", "2026-12-03");
    const tripsBefore = db.prepare("SELECT * FROM trade_roundtrips ORDER BY id").all();

    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.affectedRoundTrips).toEqual([hit]);
    applyIbkrTradeDateRepair(db, plan);
    expect(db.prepare("SELECT * FROM trade_roundtrips ORDER BY id").all()).toEqual(tripsBefore);
  });

  it("leaves stored rows in batches the manifest does not name alone, and counts them (M2)", () => {
    const plan = planIbkrTradeDateRepair(db, []);
    expect(plan.changes).toEqual([]);
    expect(plan.unexplained).toEqual([]);
    expect(plan.affectedRoundTrips).toEqual([]);
    expect(plan.outsideManifest).toEqual({ rows: allTradeRows().length, batchIds: [batchId] });
    const lines = formatIbkrTradeDateRepairReport(plan, { statements: 0, list: true });
    expect(lines).toContain(`ibkr:trade: rows in batches the manifest does not name: ${allTradeRows().length}`);
    expect(lines).toContain(`  batch ids: ${batchId}`);
  });

  it("counts a stored row with no import batch as outside the manifest", () => {
    db.prepare("UPDATE transactions SET import_batch_id = NULL WHERE source_key=?").run(KEY_DAY);
    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.outsideManifest).toEqual({ rows: 1, batchIds: [null] });
    expect(formatIbkrTradeDateRepairReport(plan, { statements: 1, list: true })).toContain("  batch ids: (no batch)");
  });

  it("a fully named manifest leaves nothing outside it", () => {
    const plan = planIbkrTradeDateRepair(db, statements());
    expect(plan.outsideManifest).toEqual({ rows: 0, batchIds: [] });
  });

  it("--list prints ids only: per reason, the affected round trips and the unnamed batches (M1)", () => {
    const evening = db
      .prepare("SELECT account_id, security_id FROM transactions WHERE source_key=?")
      .get(KEY_EVENING) as { account_id: number; security_id: number };
    const review = Number(
      db
        .prepare(
          `INSERT INTO trade_reviews (account_id, period_start, period_end, total_trades, winning_trades, losing_trades,
             win_rate, total_realized_pnl, review_markdown)
           VALUES (?, '2026-12-01', '2026-12-31', 1, 1, 0, 1, 20, 'synthetic')`,
        )
        .run(evening.account_id).lastInsertRowid,
    );
    const trip = Number(
      db
        .prepare(
          `INSERT INTO trade_roundtrips (review_id, account_id, security_id, symbol, entry_date, entry_price, entry_quantity,
             entry_cost, exit_date, exit_price, exit_quantity, exit_proceeds, holding_days, realized_pnl, return_pct)
           VALUES (?, ?, ?, 'TEST', '2026-12-07', 100, 5, 500, '2026-12-09', 104, 5, 520, 2, 20, 4)`,
        )
        .run(review, evening.account_id, evening.security_id).lastInsertRowid,
    );
    const plan = planIbkrTradeDateRepair(db, statements());

    const counts = formatIbkrTradeDateRepairReport(plan, { statements: 1, list: false });
    const listed = formatIbkrTradeDateRepairReport(plan, { statements: 1, list: true });
    // Without --list: counts only, the same lines the dry run printed before.
    expect(counts).toContain("unexplained date_mismatch: 1");
    expect(counts.some((l) => l.includes("ids:"))).toBe(false);
    // With --list: every count line is kept, and each is followed by its ids.
    for (const line of counts) expect(listed).toContain(line);
    const idsAfter = (heading: string) => listed[listed.indexOf(heading) + 1];
    expect(idsAfter("unexplained date_mismatch: 1")).toBe(`  ids: ${row(KEY_MISMATCH).id}`);
    expect(idsAfter("unexplained out_of_scope: 1")).toBe(`  ids: ${row(KEY_OUT).id}`);
    expect(idsAfter("unexplained calendar_not_covered: 1")).toBe(`  ids: ${row(KEY_UNCOVERED).id}`);
    expect(idsAfter("unexplained unreadable_stamp: 1")).toBe(`  ids: ${row(KEY_UNREADABLE).id}`);
    expect(idsAfter("unexplained no_statement_row: 0")).toBe("  ids: none");
    expect(idsAfter("affected saved round trips (listed, not rewritten): 1")).toBe(`  ids: ${trip}`);
    // No symbol, date or amount reaches the output.
    const text = listed.join("\n");
    expect(text).not.toMatch(/TEST|20\d\d-\d\d-\d\d|1000|-500|520/);
  });
});

describe("repair script contract", () => {
  const src = readFileSync(
    path.join(process.cwd(), "scripts", "repair-ibkr-overnight-trade-dates.ts"),
    "utf8",
  );

  it("leaves the filename check to the planner, fed the file's basename", () => {
    expect(src).toContain("const filename = path.basename(entry.path);");
    expect(src).not.toContain("SELECT filename FROM import_batches");
  });

  it("takes its database from --db or REPAIR_DB_PATH and prints the path before opening it", () => {
    expect(src).toContain('"--db"');
    expect(src).toContain("REPAIR_DB_PATH");
    const printed = src.indexOf("Database: ${dbPath}");
    const opened = src.indexOf("new Database(dbPath");
    expect(printed).toBeGreaterThan(-1);
    expect(opened).toBeGreaterThan(printed);
  });

  it("prints the planner's report, with ids only under --list", () => {
    expect(src).toContain('args.includes("--list")');
    expect(src).toContain("formatIbkrTradeDateRepairReport(plan, { statements: statements.length, list })");
  });

  it("backs up through takeBackup before applying and names the recompute rehearsal next", () => {
    expect(src).toContain("takeBackup(");
    expect(src.indexOf("takeBackup(")).toBeLessThan(src.indexOf("applyIbkrTradeDateRepair(db"));
    expect(src).toContain("next: rehearse scripts/recompute-tax-lots-v2.ts on this same database");
  });
});
