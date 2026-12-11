import { describe, expect, it } from "vitest";
import {
  BASE_UNUSABLE_TEXT,
  FUND_IN_FULL_CAPTION,
  HEDGE_DEFINITION,
  NOT_PROTECTION_TEXT,
  UNMEASURED_SUFFIX,
  factorSummaryCountLines,
  factorTileView,
  factorTopTierPanelView,
  tierCaption,
} from "@/lib/analysis/factor-tile-view";
import type {
  FactorExposureSummary,
  FactorExposureSummaryRow,
  FactorTopTierName,
} from "@/lib/analysis/factor-summary-types";

const row = (o: Partial<FactorExposureSummaryRow> = {}): FactorExposureSummaryRow => ({
  factor: "ai_exposure",
  topLongPct: 10,
  topOffsetPct: -2,
  topNetPct: 8,
  topGrossPct: 12,
  topTierLevels: [],
  topNames: [],
  topNetZeroCount: 0,
  topUnmodelledCount: 0,
  notRatedGrossPct: 0,
  levels: [],
  ...o,
});
const summary = (o: Partial<FactorExposureSummary> = {}): FactorExposureSummary => ({
  base: 1000,
  factors: [],
  unmodelledCount: 0,
  estimatedVolOptions: 0,
  unpricedUnderlyingOptions: 0,
  ...o,
});

describe("factorTileView", () => {
  it("carries label, headline and caption", () => {
    const v = factorTileView(row(), { label: "AI Exposure" });
    expect(v).toMatchObject({
      label: "AI Exposure",
      headlinePct: 8,
      headlineCaption: "rated in the top tier",
      baseMissing: false,
      split: { longPct: 10, hedgePct: -2 },
    });
  });
  it("omits the split when both sides are zero or null", () => {
    expect(factorTileView(row({ topLongPct: 0, topOffsetPct: 0 }), { label: "x" }).split).toBeNull();
    expect(factorTileView(row({ topLongPct: null, topOffsetPct: null }), { label: "x" }).split).toBeNull();
  });
  it("shows long only when the offset is zero", () => {
    expect(factorTileView(row({ topOffsetPct: 0 }), { label: "x" }).split).toEqual({
      longPct: 10,
      hedgePct: 0,
    });
  });
  it("shows Not rated at exactly 5 and hides it at 4.99", () => {
    expect(factorTileView(row({ notRatedGrossPct: 5 }), { label: "x" }).notRated).toEqual({ pct: 5 });
    expect(factorTileView(row({ notRatedGrossPct: 4.99 }), { label: "x" }).notRated).toBeNull();
    expect(factorTileView(row({ notRatedGrossPct: null }), { label: "x" }).notRated).toBeNull();
  });
  it("flags a missing base", () => {
    const v = factorTileView(
      row({ topNetPct: null, topLongPct: null, topOffsetPct: null }),
      { label: "x" },
    );
    expect(v.baseMissing).toBe(true);
    expect(v.headlinePct).toBeNull();
  });
});

describe("factorSummaryCountLines", () => {
  it("returns nothing when every count is zero", () => {
    expect(factorSummaryCountLines(summary())).toEqual([]);
  });
  it("returns each line only when its count is above zero", () => {
    expect(factorSummaryCountLines(summary({ estimatedVolOptions: 2 }))).toEqual([
      { key: "estimatedVol", count: 2, text: "options use an estimated volatility" },
    ]);
    expect(factorSummaryCountLines(summary({ unpricedUnderlyingOptions: 1 }))).toEqual([
      { key: "unpricedUnderlying", count: 1, text: "options have no underlying price" },
    ]);
    expect(factorSummaryCountLines(summary({ unmodelledCount: 3 }))).toEqual([
      { key: "unmodelled", count: 3, text: "positions not counted (leverage factor unknown)" },
    ]);
    expect(
      factorSummaryCountLines(
        summary({ estimatedVolOptions: 1, unpricedUnderlyingOptions: 1, unmodelledCount: 1 }),
      ).map((l) => l.key),
    ).toEqual(["estimatedVol", "unpricedUnderlying", "unmodelled"]);
  });
});

const nm = (
  symbol: string,
  netPct: number | null,
  group: "single" | "fund" = "single",
  securityId = symbol.charCodeAt(0),
): FactorTopTierName => ({ securityId, symbol, group, netPct, legs: [] });

describe("tile gross and fund hedge", () => {
  it("tile carries gross and the fund hedge share", () => {
    const v = factorTileView(
      row({
        topLongPct: 20,
        topOffsetPct: -10,
        topNetPct: 10,
        topGrossPct: 30,
        topNames: [nm("AAA", 20), nm("BBB", -4), nm("FND", -6, "fund"), nm("FNE", 3, "fund")],
      }),
      { label: "x" },
    );
    expect(v.grossPct).toBe(30);
    expect(v.fundHedgePct).toBe(-6);
    expect(v.split).toEqual({ longPct: 20, hedgePct: -10 });
  });
  it("fundHedgePct is null with no negative fund name", () => {
    expect(factorTileView(row({ topNames: [nm("AAA", -4)] }), { label: "x" }).fundHedgePct).toBeNull();
  });
});

describe("tierCaption", () => {
  it("present levels highest first; fallback", () => {
    expect(tierCaption(["High", "Very High"])).toBe("rated Very High and High");
    expect(tierCaption(["International"])).toBe("rated International");
    expect(tierCaption([])).toBe("rated in the top tier");
  });
});

describe("factorTopTierPanelView", () => {
  const base = { label: "AI Exposure", baseUsable: true };
  const full = row({
    topTierLevels: ["High", "Very High"],
    topLongPct: 17,
    topOffsetPct: -9,
    topNetPct: 8,
    topGrossPct: 26,
    topNames: [
      nm("ZZZ", 5),
      nm("AAA", 5),
      nm("BBB", 7),
      nm("FNA", 2, "fund"),
      nm("HHH", -1),
      nm("GGG", -3),
      nm("FNB", -5, "fund"),
      nm("CCC", -1),
    ],
  });

  it("orders long desc, hedges asc, ties by symbol, single first (T-R12)", () => {
    const v = factorTopTierPanelView(full, base);
    expect(v.long.map((g) => g.title)).toEqual([
      "Single securities",
      "Funds (ETFs and mutual funds)",
    ]);
    expect(v.long[0].names.map((n) => n.symbol)).toEqual(["BBB", "AAA", "ZZZ"]);
    expect(v.hedges[0].names.map((n) => n.symbol)).toEqual(["GGG", "CCC", "HHH"]);
    expect(v.hedges[1].names.map((n) => n.symbol)).toEqual(["FNB"]);
  });
  it("group subtotals add up to long and hedges", () => {
    const v = factorTopTierPanelView(full, base);
    expect(v.long.reduce((a, g) => a + (g.subtotalPct ?? 0), 0)).toBe(19);
    expect(v.hedges.reduce((a, g) => a + (g.subtotalPct ?? 0), 0)).toBe(-10);
    expect(v.long[1].subtotalPct).toBe(2);
  });
  it("omits groups with no name", () => {
    const v = factorTopTierPanelView(row({ topNames: [nm("AAA", 1)] }), base);
    expect(v.long).toHaveLength(1);
    expect(v.hedges).toEqual([]);
  });
  it("title", () => {
    expect(factorTopTierPanelView(full, base).title).toBe("AI Exposure: Very High and High");
    expect(factorTopTierPanelView(row({ topTierLevels: [] }), { label: "Crypto", baseUsable: true }).title).toBe(
      "Crypto: top tier",
    );
  });
  it("base unusable: state and text; no lists, figures null (Review Focus 5)", () => {
    const v = factorTopTierPanelView(full, { ...base, baseUsable: false });
    expect(v.state).toBe("base-unusable");
    expect(v.stateText).toBe(BASE_UNUSABLE_TEXT);
    expect([v.netPct, v.grossPct, v.longPct, v.hedgePct]).toEqual([null, null, null, null]);
    expect(v.long).toEqual([]);
    expect(v.hedges).toEqual([]);
  });
  it("empty tier: no positions sentence (Review Focus 5)", () => {
    const v = factorTopTierPanelView(row({ topNames: [], topTierLevels: [] }), base);
    expect(v.state).toBe("empty");
    expect(v.stateText).toBe("No positions rated in the top tier in this scope.");
  });
  it("empty because every name nets to zero: says so, not 'No positions'", () => {
    const v = factorTopTierPanelView(
      row({ topNames: [], topNetZeroCount: 2, topTierLevels: ["High"] }),
      base,
    );
    expect(v.state).toBe("empty");
    expect(v.stateText).toBe("Every name rated High in this scope nets to zero.");
    expect(v.netZeroCount).toBe(2);
  });
  it("only unmeasurable rows: state unmeasured, never empty (T-R10)", () => {
    const v = factorTopTierPanelView(
      row({ topNames: [], topUnmodelledCount: 2, topTierLevels: ["High"] }),
      base,
    );
    expect(v.state).toBe("unmeasured");
    // The count is never baked into plain text (privacy): the panel renders
    // <Count> + UNMEASURED_SUFFIX, so stateText is null here.
    expect(v.stateText).toBeNull();
    expect(UNMEASURED_SUFFIX).toBe(
      "positions rated in this tier could not be measured and are left out.",
    );
    expect(v.unmodelledCount).toBe(2);
  });
  it("ok state carries counts and figures", () => {
    const v = factorTopTierPanelView({ ...full, topNetZeroCount: 1, topUnmodelledCount: 3 }, base);
    expect(v).toMatchObject({ state: "ok", stateText: null, netPct: 8, grossPct: 26, longPct: 17, hedgePct: -9, netZeroCount: 1, unmodelledCount: 3 });
  });
  it("keeps legs as given", () => {
    const withLegs: FactorTopTierName = {
      ...nm("AAA", 4),
      legs: [
        { securityId: 1, label: "shares", netPct: 6, estimate: null },
        { securityId: 2, label: "AAA Jan 50 P", netPct: -2, estimate: "default-volatility" },
      ],
    };
    const v = factorTopTierPanelView(row({ topNames: [withLegs] }), base);
    expect(v.long[0].names[0].legs.map((l) => l.label)).toEqual(["shares", "AAA Jan 50 P"]);
  });
});

describe("exported sentences", () => {
  it("the four exported sentences are verbatim", () => {
    expect(FUND_IN_FULL_CAPTION).toBe(
      "A fund counts in full under its own rating: a put on a sector fund counts as a full hedge here, and the names inside a broad fund rated lower count as none. Look-through by fund holdings is not built yet.",
    );
    expect(HEDGE_DEFINITION).toBe(
      "Hedges & shorts are names whose exposure is negative after netting each name: for example long puts, short shares, short calls or an inverse fund.",
    );
    expect(BASE_UNUSABLE_TEXT).toBe(
      "Exposure shares are not shown: net worth is missing, zero, negative, or too small next to gross exposure.",
    );
    expect(NOT_PROTECTION_TEXT).toBe("This is exposure at today's delta, not protection in a sell-off.");
  });
});
