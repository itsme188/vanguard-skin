import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { anchorIndex } from "../helpers/source-anchor";

const page = readFileSync("app/dashboard/analysis/page.tsx", "utf8");
const view = readFileSync("app/dashboard/components/AnalysisView.tsx", "utf8");

describe("Diagnostics phase B/C layout", () => {
  it("orders the diagnostics return per C-R2", () => {
    const ret = anchorIndex(page, "Analysis · Diagnostics</h2>");
    const order = [
      "<TrustStrip scope={scope} />",
      "<FactorSummaryStrip",
      "<AnalysisView\n",
      "Market read-outs</h3>",
      "<SignificantMovesCard",
      "<IncomeYieldSection scope={scope} />",
    ].map((n) => anchorIndex(page, n, ret, n));
    for (let i = 1; i < order.length; i++) {
      expect(order[i]).toBeGreaterThan(order[i - 1]);
    }
  });

  it("defaults to sector and ai_exposure", () => {
    expect(page).toContain('mode === "factors" ? "ai_exposure" : "sector"');
    expect(view).toContain('navigate({ mode: "classification", dimension: "sector" })');
    expect(view).toContain('navigate({ mode: "factors", dimension: "ai_exposure" })');
  });
});
