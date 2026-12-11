import { describe, expect, it } from "vitest";
import {
  factorSummaryCountLines,
  factorTileView,
} from "@/lib/analysis/factor-tile-view";
import type {
  FactorExposureSummary,
  FactorExposureSummaryRow,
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
      headlineCaption: "rated High or above",
      baseMissing: false,
      split: { longPct: 10, offsetPct: -2 },
    });
  });
  it("omits the split when both sides are zero or null", () => {
    expect(factorTileView(row({ topLongPct: 0, topOffsetPct: 0 }), { label: "x" }).split).toBeNull();
    expect(factorTileView(row({ topLongPct: null, topOffsetPct: null }), { label: "x" }).split).toBeNull();
  });
  it("shows long only when the offset is zero", () => {
    expect(factorTileView(row({ topOffsetPct: 0 }), { label: "x" }).split).toEqual({
      longPct: 10,
      offsetPct: 0,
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
