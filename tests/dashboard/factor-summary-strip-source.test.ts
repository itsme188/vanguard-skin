import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { anchorIndex } from "../helpers/source-anchor";

const src = readFileSync(
  "app/dashboard/components/analysis/FactorSummaryStrip.tsx",
  "utf8",
);

describe("FactorSummaryStrip source pins", () => {
  it("is a client component reading numbers through the privacy module", () => {
    expect(src.startsWith('"use client"')).toBe(true);
    expect(src).toMatch(/import \{[^}]*\bPct\b[^}]*\} from "@\/lib\/privacy\/components"/);
    expect(src).toMatch(/import \{[^}]*\bCount\b[^}]*\} from "@\/lib\/privacy\/components"/);
  });
  it("never formats a number by hand", () => {
    expect(src).not.toContain("toFixed(");
    expect(src).not.toContain("toLocaleString(");
  });
  it("renders every tile as a Next Link inside a two-column mobile grid", () => {
    const map = anchorIndex(src, "summary.factors.map");
    const tail = src.slice(map);
    expect(tail).toContain("<Link");
    expect(src).toContain("grid-cols-2 md:grid-cols-4");
    expect(src).toContain("focus-visible:outline");
  });
  it("links to Factor Exposure with the factor's dimension", () => {
    for (const p of ["view:", "scope", "mode:", "dimension:"]) expect(src).toContain(p);
    expect(src).toContain('"diagnostics"');
    expect(src).toContain('"factors"');
  });
  it("hand-writes no tint pairs or faded status text", () => {
    expect(src).not.toMatch(/bg-up\/\d+ text-up|text-up\/\d+/);
  });
  it("Net and Gross are equal headline figures", () => {
    const map = anchorIndex(src, "summary.factors.map");
    const tail = src.slice(map);
    expect(tail).toMatch(/>\s*Net\s*</);
    expect(tail).toMatch(/>\s*Gross\s*</);
    expect(tail).toMatch(/text-2xl font-semibold[^"]*"[^>]*>\s*<Pct value=\{view\.headlinePct\}/);
    expect(tail).toMatch(/text-2xl font-semibold[^"]*"[^>]*>\s*<Pct value=\{view\.grossPct\}/);
    expect(tail).toContain("flex flex-wrap gap-x-4 gap-y-1");
    expect(tail.split('<div className="min-w-0">').length - 1).toBe(2);
    expect(src.split("view.headlineCaption").length - 1).toBe(1);
  });
  it("split reads long · hedges, hedges in text-down", () => {
    expect(src).toContain("long ");
    expect(src).toContain(" · hedges ");
    expect(src).toMatch(/<Pct value=\{view\.split\.hedgePct\}[^>]*className="text-down"/);
    expect(src.replace("outline-offset-2", "")).not.toContain("offset");
  });
  it("fund hedges get their own line", () => {
    expect(src).toMatch(/of which funds\s*<Pct value=\{view\.fundHedgePct\}[^>]*className="text-down"/);
  });
  it("the note reads the shared constants", () => {
    for (const c of ["FUND_IN_FULL_CAPTION", "HEDGE_DEFINITION", "BASE_UNUSABLE_TEXT"]) {
      expect(src).toContain(c);
    }
    expect(src).not.toContain("Hedges & shorts are names");
    expect(src).not.toContain("A fund counts in full");
    expect(src).not.toContain("Exposure shares are not shown");
    expect(src).not.toContain("Net worth not on file");
  });
  it("Not rated names its base", () => {
    expect(src).toMatch(/of this scope(?:'|&apos;)s gross exposure/);
  });
});
