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

// Task 4 (T-R7): a strip factor's page shows the top-tier panel in place of
// the donut and the whole-book badge; the Breakdown folds into a details.
describe("Factor page top-tier layout", () => {
  const body = view.slice(anchorIndex(view, "export function AnalysisView("));

  it("page passes the factor summary to AnalysisView", () => {
    const at = anchorIndex(page, "<AnalysisView\n");
    const end = anchorIndex(page, "/>", at);
    expect(page.slice(at, end)).toContain("factorSummary=");
  });

  it("the prop is optional and showTopTier depends only on mode and dimension", () => {
    expect(view).toMatch(/factorSummary\?: FactorExposureSummary \| null/);
    const m = view.match(/const showTopTier\s*=\s*([^;]+);/);
    expect(m).not.toBeNull();
    expect(m![1].replace(/\s+/g, " ").trim()).toBe(
      "isFactorMode && STRIP_FACTORS.includes(currentDimension as FactorColumn)",
    );
    expect(m![1]).not.toContain("factorSummary");
  });

  it("renders the panel with the matching row, label and base", () => {
    expect(body).toMatch(/<FactorTopTierPanel[\s\S]*?row=\{topTierRow\}/);
    expect(body).toContain("FACTOR_LABELS[");
    expect(view).toContain("factorSummary.base != null");
    expect(view).toMatch(/import \{ FactorTopTierPanel \} from "\.\/analysis\/FactorTopTierPanel"/);
  });

  it("top-tier branch: no donut, no badge, Breakdown inside a closed details", () => {
    const branch = anchorIndex(body, "{showTopTier ? (");
    const donut = anchorIndex(body, "Allocation by", branch);
    const topTier = body.slice(branch, donut);
    expect(topTier).toContain("<FactorTopTierPanel");
    expect(topTier).not.toContain("<PieChart");
    expect(topTier).not.toContain("Net exposure");
    expect(topTier).toContain("<details");
    expect(topTier).not.toMatch(/<details[^>]*\bopen\b/);
    expect(topTier).toMatch(/<summary[^>]*>\s*All levels, including those not counted above\s*<\/summary>/);
    expect(topTier).toContain("{breakdownTable}");
  });

  it("other branch keeps today's donut card, badge and table", () => {
    const branch = anchorIndex(body, "{showTopTier ? (");
    const rest = body.slice(anchorIndex(body, "Allocation by", branch));
    expect(rest).toContain("<PieChart");
    expect(rest).toContain("Net exposure");
    expect(rest).toContain("{breakdownTable}");
    expect(rest).toContain('<h3 className="text-sm font-medium text-ink">Breakdown</h3>');
  });

  it("the Breakdown table keeps its drill handler", () => {
    const table = body.slice(anchorIndex(body, "const breakdownTable"));
    expect(table).toContain("onClick={");
    expect(table).toContain("handleClassificationDrill(row.group_name)");
    expect(table).toContain("PERCENT_BASIS.breakdownCaption");
  });
});

// Fix round 1: on a top-tier page there is no donut, so the Breakdown inside
// the details carries no slice-colour dot and its leveraged note does not name
// the hidden Net exposure badge. Every other page keeps both, as before.
describe("Breakdown leftovers on a top-tier page", () => {
  const table = view.slice(
    anchorIndex(view, "const breakdownTable"),
    anchorIndex(view, "const dimensionPills"),
  );

  it("the slice-colour dot renders only when showTopTier is false", () => {
    const dot = anchorIndex(table, "w-2.5 h-2.5 rounded-full");
    const before = table.slice(Math.max(0, dot - 200), dot);
    expect(before).toMatch(/\{!showTopTier && \(\s*<span\s+className=\{`$/);
    expect(table.split("w-2.5 h-2.5 rounded-full").length - 1).toBe(1);
  });

  it("the caption names the badge only when the badge is on screen", () => {
    expect(table).toContain(
      '<p className="mt-3 text-xs text-ink-dim">{showTopTier ? PERCENT_BASIS.breakdownCaptionTopTier : PERCENT_BASIS.breakdownCaption}</p>',
    );
    expect(table.split("PERCENT_BASIS.breakdownCaption").length - 1).toBe(2); // ...TopTier and the plain one
  });

  it("the leveraged note names the badge only when the badge is on screen", () => {
    expect(table).toContain(
      '{showTopTier ? "Left out of Net exp %:" : "Left out of Net exp % and the Net exposure badge:"}{" "}',
    );
    expect(table.split("Net exposure badge").length - 1).toBe(1);
  });
});
