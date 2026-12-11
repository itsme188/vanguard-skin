/**
 * Full-sync security classification (R6): throttle, failure handling, write
 * guard, bond rule, empty-answer rule. Invented symbols (ZZ*), migrated
 * schema, AI mocked at generateTextForFeature.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";

vi.mock("@/lib/ai/generate", () => ({
  generateTextForFeature: vi.fn(),
  AIRefusalError: class AIRefusalError extends Error {},
}));
vi.mock("@/lib/ai/models", () => ({
  resolveFeatureModel: vi.fn(() => ({ provider: "anthropic", modelId: "test-model" })),
}));

import { runMigrations } from "@/lib/db/migrate";
import { generateTextForFeature } from "@/lib/ai/generate";
import { classifySecurities } from "@/lib/compute/classify-securities";
import { runSecurityClassifySync } from "@/lib/compute/classify-securities-sync";

const mocked = generateTextForFeature as unknown as ReturnType<typeof vi.fn>;
let db: Database.Database;

beforeEach(() => {
  mocked.mockReset();
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function sec(symbol: string, name: string, type = "stock"): number {
  return Number(
    db.prepare("INSERT INTO securities (symbol, name, security_type) VALUES (?, ?, ?)").run(symbol, name, type)
      .lastInsertRowid,
  );
}
function hold(id: number, quantity = 10, date = "2026-12-01") {
  db.prepare(
    "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (1, ?, ?, ?, ?)",
  ).run(id, quantity, date, `test:${id}:${date}`);
}
function reply(symbols: string[]) {
  return {
    text: JSON.stringify(
      symbols.map((symbol) => ({
        symbol,
        fund_category: "US Large Cap Equity",
        geography: "US",
        market_cap_category: "Large",
        style: "Blend",
      })),
    ),
    finishReason: "stop",
  };
}
/** Mock that answers every symbol named in the prompt. */
function answerAll() {
  mocked.mockImplementation(async (_f: string, o: { prompt: string }) => {
    const syms = [...o.prompt.matchAll(/^- (\S+):/gm)].map((m) => m[1]);
    return reply(syms);
  });
}
function sentSymbols(): string[] {
  return mocked.mock.calls.flatMap((c) => [...(c[1] as { prompt: string }).prompt.matchAll(/^- (\S+):/gm)].map((m) => m[1]));
}
const source = (id: number) =>
  (db.prepare("SELECT classification_source AS s FROM securities WHERE id = ?").get(id) as { s: string | null }).s;

describe("runSecurityClassifySync throttle", () => {
  it("sends a new held stock once, then not again the same day", async () => {
    const a = sec("ZZAAA", "Zed Alpha Corp");
    hold(a);
    answerAll();
    const r1 = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(r1.aiClassified).toBe(1);
    expect(source(a)).toBe("auto_ai");
    // Force it unresolved again to prove the throttle (not the stamp) stops it.
    db.prepare("UPDATE securities SET classification_source = NULL WHERE id = ?").run(a);
    const r2 = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(r2.skippedByThrottle).toBe(1);
    expect(r2.aiClassified).toBe(0);
    expect(sentSymbols()).toEqual(["ZZAAA"]);
  });

  it("set churn {A} -> {A,B} -> {A} sends A once and B once", async () => {
    const a = sec("ZZAAA", "Zed Alpha Corp");
    const b = sec("ZZBBB", "Zed Beta Corp");
    hold(a);
    // A never gets classified (empty answer), so it stays a candidate.
    mocked.mockImplementation(async (_f: string, o: { prompt: string }) => {
      const syms = [...o.prompt.matchAll(/^- (\S+):/gm)].map((m) => m[1]);
      return reply(syms.filter((s) => s !== "ZZAAA"));
    });
    await runSecurityClassifySync(db, { today: "2026-12-11" });
    hold(b, 5, "2026-12-02");
    await runSecurityClassifySync(db, { today: "2026-12-11" });
    db.prepare("INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (1, ?, 0, '2026-12-03', 'tomb:b')").run(b);
    await runSecurityClassifySync(db, { today: "2026-12-11" });
    const sent = sentSymbols();
    expect(sent.filter((s) => s === "ZZAAA")).toHaveLength(1);
    expect(sent.filter((s) => s === "ZZBBB")).toHaveLength(1);
  });

  it("a partial answer records the ids sent; the next day retries the unclassified one", async () => {
    const a = sec("ZZAAA", "Zed Alpha Corp");
    const b = sec("ZZBBB", "Zed Beta Corp");
    hold(a);
    hold(b);
    mocked.mockImplementation(async (_f: string, o: { prompt: string }) => {
      const syms = [...o.prompt.matchAll(/^- (\S+):/gm)].map((m) => m[1]);
      return reply(syms.filter((s) => s === "ZZAAA"));
    });
    const r1 = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(r1.aiClassified).toBe(1);
    expect(source(b)).toBeNull();
    mocked.mockClear();
    const sameDay = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(sameDay.skippedByThrottle).toBe(1);
    expect(mocked).not.toHaveBeenCalled();
    answerAll();
    const nextDay = await runSecurityClassifySync(db, { today: "2026-12-12" });
    expect(nextDay.aiClassified).toBe(1);
    expect(source(b)).toBe("auto_ai");
  });

  it("an all-failed pass records nothing, so the next run retries", async () => {
    const a = sec("ZZAAA", "Zed Alpha Corp");
    hold(a);
    mocked.mockRejectedValue(new Error("account problem"));
    const r1 = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(r1.errors.length).toBeGreaterThan(0);
    expect(r1.aiClassified).toBe(0);
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'security_classify_ai_attempts'").get()).toBeUndefined();
    answerAll();
    const r2 = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(r2.aiClassified).toBe(1);
  });

  it("an unreadable throttle row is treated as empty", async () => {
    const a = sec("ZZAAA", "Zed Alpha Corp");
    hold(a);
    db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('security_classify_ai_attempts', '{nope', datetime('now'))").run();
    answerAll();
    const r = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(r.aiClassified).toBe(1);
  });

  it("never sends a security that is not held", async () => {
    sec("ZZNOHOLD", "Zed Unheld Corp");
    const sold = sec("ZZSOLD", "Zed Sold Corp");
    hold(sold, 10, "2026-11-01");
    hold(sold, 0, "2026-11-20");
    answerAll();
    const r = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(mocked).not.toHaveBeenCalled();
    expect(r.aiClassified).toBe(0);
  });
});

describe("AI write guard and acceptance", () => {
  it("a manual classification written while the AI call is pending survives and is not counted", async () => {
    const a = sec("ZZAAA", "Zed Alpha Corp");
    hold(a);
    mocked.mockImplementation(async () => {
      db.prepare(
        "UPDATE securities SET fund_category = 'Mine', classification_source = 'manual' WHERE id = ?",
      ).run(a);
      return reply(["ZZAAA"]);
    });
    const r = await runSecurityClassifySync(db, { today: "2026-12-11" });
    const row = db.prepare("SELECT fund_category, classification_source FROM securities WHERE id = ?").get(a) as Record<string, string>;
    expect(row).toEqual({ fund_category: "Mine", classification_source: "manual" });
    expect(r.aiClassified).toBe(0);
  });

  it("an element that cleans to all-empty is not stamped", async () => {
    const a = sec("ZZAAA", "Zed Alpha Corp");
    const b = sec("ZZBBB", "Zed Beta Corp");
    hold(a);
    hold(b);
    mocked.mockResolvedValue({
      text: JSON.stringify([
        { symbol: "ZZAAA", fund_category: "null", geography: "none", market_cap_category: "N/A", style: "" },
        { symbol: "ZZBBB", fund_category: "US Large Cap Equity", geography: "US", market_cap_category: "null", style: "null" },
      ]),
      finishReason: "stop",
    });
    const r = await runSecurityClassifySync(db, { today: "2026-12-11" });
    expect(source(a)).toBeNull();
    expect(source(b)).toBe("auto_ai");
    expect(r.aiClassified).toBe(1);
  });
});

describe("static bond rule", () => {
  it("stamps a Treasury-named bond and a 912 CUSIP, not a corporate bond", () => {
    const corp = sec("ZZCORP1", "ZED INDUSTRIES 4.5% 2030", "bond");
    const tName = sec("ZZTRSY1", "U S TREASURY NOTE 2031", "bond");
    const tbill = sec("ZZBILL1", "ZED T-BILL DUE 2027", "bond");
    const cusip = sec("912ZZ0001", "SOME NOTE", "bond");
    const res = classifySecurities(db);
    expect(source(tName)).toBe("auto");
    expect(source(tbill)).toBe("auto");
    expect(source(cusip)).toBe("auto");
    expect(source(corp)).toBeNull();
    expect(res.unresolved.map((u) => u.id)).toEqual([corp]);
  });

  it("a held corporate bond goes to the AI pass", async () => {
    const corp = sec("ZZCORP1", "ZED INDUSTRIES 4.5% 2030", "bond");
    hold(corp);
    mocked.mockResolvedValue({
      text: JSON.stringify([{ symbol: "ZZCORP1", fund_category: "Corporate Bond", geography: "US", market_cap_category: "null", style: "null" }]),
      finishReason: "stop",
    });
    await runSecurityClassifySync(db, { today: "2026-12-11" });
    const row = db.prepare("SELECT fund_category, classification_source FROM securities WHERE id = ?").get(corp) as Record<string, string>;
    expect(row.classification_source).toBe("auto_ai");
    expect(row.fund_category).not.toBe("US Treasury");
  });
});
