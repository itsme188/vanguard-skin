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
});
