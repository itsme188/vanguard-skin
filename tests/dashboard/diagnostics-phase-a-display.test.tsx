// tests/dashboard/diagnostics-phase-a-display.test.tsx
//
// Analysis Diagnostics phase A, display side (rulings R2, R4, R5):
//   - the Not applicable definition line under Market Cap / Style rows;
//   - the heatmap cell rule (Not applicable on five factors, ahead of Blend),
//     its colour, sort rank and legend;
//   - the Sector tilt bar opens the Breakdown's sector drill path;
//   - the server's cash-fund sector label equals the concentration card's.
// No DOM harness: pure helpers are called directly, wiring is source-pinned.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { anchorIndex } from "@/tests/helpers/source-anchor";
import {
  NOT_APPLICABLE_SIZE_STYLE_DEFINITION,
  notApplicableBucketDefinition,
} from "@/lib/analysis/percent-bases";
import {
  FACTOR_COLUMNS,
  FACTOR_SORT_RANK,
  FIXED_INCOME_NOT_APPLICABLE_FACTORS,
  NOT_APPLICABLE_LEVEL,
  displayFactorLevel,
  getFactorColor,
} from "@/lib/factors";
import { cellValue } from "@/app/dashboard/components/FactorHeatmap";
import { CASH_FUNDS_LABEL } from "@/app/dashboard/components/analysis/ClassificationCard";
import { ANALYSIS_CASH_FUNDS_SECTOR } from "@/lib/queries/analysis";

const read = (p: string) => readFileSync(p, "utf8");

describe("R2: the Not applicable definition line", () => {
  it("defines the Not applicable row of Market Cap and Style only", () => {
    expect(notApplicableBucketDefinition("market_cap_category", "Not applicable")).toBe(
      NOT_APPLICABLE_SIZE_STYLE_DEFINITION
    );
    expect(notApplicableBucketDefinition("style", "Not applicable")).toBe(NOT_APPLICABLE_SIZE_STYLE_DEFINITION);
    expect(NOT_APPLICABLE_SIZE_STYLE_DEFINITION).toBe(
      "Bonds, bond funds and cash funds have no market-cap size or growth/value style."
    );
    expect(notApplicableBucketDefinition("style", "Blend")).toBeNull();
    expect(notApplicableBucketDefinition("geography", "Not applicable")).toBeNull();
    expect(notApplicableBucketDefinition("ai_exposure", "Not applicable")).toBeNull();
  });

  it("AnalysisView renders it under the row, after the geography definition", () => {
    const s = read("app/dashboard/components/AnalysisView.tsx");
    const at = anchorIndex(s, "const bucketDefinition =");
    const block = s.slice(at, anchorIndex(s, "return (", at));
    expect(block).toMatch(/notApplicableBucketDefinition\(currentDimension, row\.group_name\)/);
    expect(s).toMatch(/\{bucketDefinition && \(/);
  });
});

describe("R5: the heatmap's display rule", () => {
  const base = {
    interest_rate_sensitive: "High",
    growth_vs_value: "Value",
    cyclical: "Low",
    international_exposure: "Low",
    geopolitical_onshoring: "Low",
    tariff_exposure: "Low",
    ai_exposure: "No",
    crypto_adjacent: "No",
    regulatory_risk: "Low",
  };

  it("a flagged row shows Not applicable on the five company-business factors, stored levels on the other four", () => {
    const row = { ...base, style: null, factor_not_applicable: true };
    const shown = Object.fromEntries(FACTOR_COLUMNS.map((c) => [c, cellValue(row, c)]));
    expect(shown).toEqual({
      interest_rate_sensitive: "High",
      growth_vs_value: NOT_APPLICABLE_LEVEL,
      cyclical: "Low",
      international_exposure: "Low",
      geopolitical_onshoring: NOT_APPLICABLE_LEVEL,
      tariff_exposure: NOT_APPLICABLE_LEVEL,
      ai_exposure: NOT_APPLICABLE_LEVEL,
      crypto_adjacent: NOT_APPLICABLE_LEVEL,
      regulatory_risk: "Low",
    });
    expect([...FIXED_INCOME_NOT_APPLICABLE_FACTORS].sort()).toEqual(
      ["ai_exposure", "crypto_adjacent", "geopolitical_onshoring", "growth_vs_value", "tariff_exposure"]
    );
  });

  it("Not applicable beats the Blend override; an unflagged Blend row still reads Blend", () => {
    expect(cellValue({ ...base, style: "Blend", factor_not_applicable: true }, "growth_vs_value")).toBe(
      NOT_APPLICABLE_LEVEL
    );
    expect(cellValue({ ...base, style: "Blend", factor_not_applicable: false }, "growth_vs_value")).toBe("Blend");
    expect(cellValue({ ...base, style: null, factor_not_applicable: false }, "ai_exposure")).toBe("No");
  });

  it("an unflagged row with nothing stored stays empty, a flagged one reads Not applicable", () => {
    expect(displayFactorLevel("ai_exposure", null, false)).toBeNull();
    expect(displayFactorLevel("ai_exposure", null, true)).toBe(NOT_APPLICABLE_LEVEL);
    expect(displayFactorLevel("interest_rate_sensitive", null, true)).toBeNull();
  });

  it("Not applicable has a neutral colour of its own and the lowest sort rank", () => {
    expect(getFactorColor(NOT_APPLICABLE_LEVEL)).toBe("#94A3B8");
    expect(getFactorColor(NOT_APPLICABLE_LEVEL)).not.toBe(getFactorColor("Unknown"));
    const lowest = Math.min(...Object.values(FACTOR_SORT_RANK));
    expect(FACTOR_SORT_RANK[NOT_APPLICABLE_LEVEL]).toBe(lowest);
    expect(Object.entries(FACTOR_SORT_RANK).filter(([, v]) => v === lowest)).toHaveLength(1);
  });

  it("the heatmap reads cells through cellValue and lists Not applicable in its legend", () => {
    const s = read("app/dashboard/components/FactorHeatmap.tsx");
    const legend = s.slice(anchorIndex(s, "{/* Legend */}"));
    expect(legend).toContain("{ label: NOT_APPLICABLE_LEVEL, color: getFactorColor(NOT_APPLICABLE_LEVEL) }");
    const cells = s.slice(anchorIndex(s, "{FACTOR_COLUMNS.map((col, colIdx) => {"));
    expect(cells.slice(0, 200)).toContain("const value = cellValue(row, col);");
  });
});

describe("R4: Sector tilt click and the cash-fund label", () => {
  it("the Sector tilt bar opens the Breakdown's classification sector path", () => {
    const s = read("app/dashboard/components/FactorAnalysis.tsx");
    const at = anchorIndex(s, "tilt={data.sectorTilt}");
    const block = s.slice(at, anchorIndex(s, "/>", at));
    expect(block).toContain('setDrillFilter({ kind: "classification", dimension: "sector", bucket: label })');
    expect(block).not.toContain('kind: "sector"');
  });

  it("the server's cash-fund sector bucket uses the concentration card's words", () => {
    expect(ANALYSIS_CASH_FUNDS_SECTOR).toBe(CASH_FUNDS_LABEL);
  });
});
