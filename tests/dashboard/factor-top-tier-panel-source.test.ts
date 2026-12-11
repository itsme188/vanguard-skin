import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { anchorIndex } from "../helpers/source-anchor";

// Source pins for the factor page's top-tier panel (Task 4; rulings T-R6..T-R12).
// No DOM harness in this repo: the rendered output is checked in
// factor-top-tier-panel-render.test.tsx.
const PANEL = "app/dashboard/components/analysis/FactorTopTierPanel.tsx";
const src = existsSync(PANEL) ? readFileSync(PANEL, "utf8") : "";

describe("FactorTopTierPanel source pins", () => {
  it("exists as a client component reading numbers through the privacy module", () => {
    expect(src.startsWith('"use client"')).toBe(true);
    expect(src).toMatch(/import \{[^}]*\bPct\b[^}]*\} from "@\/lib\/privacy\/components"/);
    expect(src).toMatch(/import \{[^}]*\bCount\b[^}]*\} from "@\/lib\/privacy\/components"/);
    expect(src).toContain("export function FactorTopTierPanel(");
  });

  it("never formats a number by hand", () => {
    expect(src).not.toContain("toFixed(");
    expect(src).not.toContain("toLocaleString(");
  });

  it("imports no server code", () => {
    expect(src).not.toMatch(/from "@\/lib\/(compute|queries|format|db)/);
    expect(src).not.toMatch(/from "@\/lib\/tws/);
  });

  it("reads the view helper and the shared sentences", () => {
    expect(src).toContain("factorTopTierPanelView(");
    for (const c of ["FUND_IN_FULL_CAPTION", "HEDGE_DEFINITION", "NOT_PROTECTION_TEXT"]) {
      expect(src).toContain(c);
    }
    expect(src).not.toContain("Hedges & shorts are names");
    expect(src).not.toContain("A fund counts in full");
    expect(src).not.toContain("not protection in a sell-off");
  });

  it("shows the load failure and the non-ok states through EmptySection", () => {
    expect(src).toContain("<EmptySection");
    expect(src).toContain("Top-tier exposure could not be loaded.");
    const nullBranch = anchorIndex(src, "row === null");
    expect(src.slice(nullBranch, nullBranch + 400)).toContain("<EmptySection");
    expect(src).toContain('view.state !== "ok"');
    expect(src).toContain("view.stateText");
    expect(src).toContain('view.state === "unmeasured"');
  });

  it("prints the four headline figures, Net and Gross largest", () => {
    for (const label of ["Net", "Gross", "Long", "Hedges &amp; shorts"]) {
      const at = anchorIndex(src, `>${label}<`, 0, label);
      expect(src.slice(at, at + 300), label).toContain("<Pct");
    }
    expect(src).toMatch(/text-2xl font-semibold[^"]*"[^>]*>\s*<Pct value=\{view\.netPct\}/);
    expect(src).toMatch(/text-2xl font-semibold[^"]*"[^>]*>\s*<Pct value=\{view\.grossPct\}/);
    expect(src).toMatch(/text-lg[^"]*"[^>]*>\s*<Pct value=\{view\.longPct\}/);
    expect(src).toMatch(/<Pct value=\{view\.hedgePct\}[^>]*className="text-down"/);
    expect(src).toContain("grid-cols-2 md:grid-cols-4");
  });

  it("lists Long and Hedges & shorts in two columns stacked on a phone", () => {
    expect(src).toContain("md:grid-cols-2");
    expect(src).toContain("view.long");
    expect(src).toContain("view.hedges");
  });

  it("renders groups with their titles and subtotals", () => {
    expect(src).toContain("group.title");
    expect(src).toMatch(/<Pct value=\{group\.subtotalPct\}/);
  });

  it("links every name to its security and prints its figure", () => {
    expect(src).toMatch(/<SymbolLink[^>]*securityId=\{name\.securityId\}[^>]*symbol=\{name\.symbol\}/);
    expect(src).toMatch(/<Pct value=\{name\.netPct\}/);
  });

  it("prints legs through Pct and marks an estimate with its reason", () => {
    expect(src).toMatch(/<Pct\s+value=\{leg\.netPct\}/);
    expect(src).toContain("leg.label");
    expect(src).toMatch(/title=\{[^}]*\}[^>]*>\s*est\./);
    expect(src).toContain("delta from an assumed volatility");
    expect(src).toContain("no underlying price: valued by market value");
    expect(src).toContain("includes an estimate");
  });

  it("hedge figures are text-down", () => {
    expect(src).toMatch(/hedge[\s\S]{0,200}className=\{?[^>]*text-down/);
    expect(src).not.toMatch(/bg-up\/\d+ text-up|text-up\/\d+|bg-down\/\d+ text-down/);
  });

  it("counts zero-net and unmeasured names through Count", () => {
    expect(src).toMatch(/<Count value=\{view\.netZeroCount\}/);
    expect(src).not.toContain("names net to zero");
    expect(src.split("NET_ZERO_SUFFIX").length - 1).toBe(3); // import + ok line + empty state
    // One copy of the unmeasured words (UNMEASURED_SUFFIX), used by both the
    // empty state and the count line, always after a <Count>.
    expect(src).not.toContain("could not be measured");
    const uses = src.match(/<Count value=\{view\.unmodelledCount\} \/>\{" "\}\s*\{UNMEASURED_SUFFIX\}/g) ?? [];
    expect(uses.length).toBe(2);
    expect(src.split("UNMEASURED_SUFFIX").length - 1).toBe(3); // import + two uses
  });

  it("the title heading never wraps", () => {
    expect(src).toMatch(/<h3[^>]*whitespace-nowrap![^>]*>\s*\{view\.title\}/);
  });
});
