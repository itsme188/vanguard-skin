// Ruling B-R9 (plan 2026-12-11-diagnostics-phase-bc.md): the heatmap marks a
// row whose net delta-adjusted exposure is negative with an "offset" chip,
// and the Diagnostics page asks the reader for the direction (it is opt-in,
// so the weight-only readers such as computeMacroFactorTilts never pay for it).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..");
const heatmap = readFileSync(join(root, "app/dashboard/components/FactorHeatmap.tsx"), "utf8");
const page = readFileSync(join(root, "app/dashboard/analysis/page.tsx"), "utf8");

describe("factor heatmap direction chip", () => {
  it("renders an offset Chip only for direction === offset", () => {
    expect(heatmap).toContain('row.direction === "offset"');
    expect(heatmap).toMatch(/<Chip tone="down"[^>]*>\s*offset\s*<\/Chip>/);
  });

  it("says when exposure is not modelled instead of showing a neutral chip", () => {
    expect(heatmap).toContain("row.direction === null");
    expect(heatmap).toContain("exposure not modelled");
  });

  it("the Diagnostics page opts into the direction", () => {
    expect(page).toContain("getFactorHeatmap(db, accountIds, { withDirection: true })");
  });
});
