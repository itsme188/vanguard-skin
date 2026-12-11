// tests/factors/factor-top-tier.test.ts
//
// Diagnostics phase B, ruling B-R2 (plan docs/superpowers/plans/
// 2026-12-11-diagnostics-phase-bc.md): a factor's TOP TIER is one constant,
// FACTOR_TOP_TIER_LEVELS (High, Very High, International, Yes). This file
// walks every level a writer can store (the classifier's scales, its
// training examples and its bond/cash defaults, the demo seed, the standard
// scale, and the display vocabulary) and requires each one to be EITHER in
// the top tier OR explicitly listed below it, so a new level spelling fails
// here until someone decides which side of the line it sits on.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  FACTOR_BELOW_TOP_TIER_LEVELS,
  FACTOR_COLUMNS,
  FACTOR_SORT_RANK,
  FACTOR_TOP_TIER_LEVELS,
  LEVEL_COLORS,
  NOT_APPLICABLE_LEVEL,
  STANDARD_LEVELS,
  STRIP_FACTORS,
  isFactorTopTier,
} from "@/lib/factors";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** The classifier prompt's "Factor value scales" lines: `- <factor>: A / B / C (note)`. */
function classifierScaleLevels(): Map<string, string[]> {
  const src = read("lib/compute/classify-factors.ts");
  const start = src.indexOf("Factor value scales:");
  expect(start, "classifier prompt lost its 'Factor value scales:' block").toBeGreaterThan(-1);
  const block = src.slice(start, src.indexOf("Also provide sector", start));
  const scales = new Map<string, string[]>();
  for (const line of block.split("\n")) {
    const m = /^- ([a-z_]+): (.+)$/.exec(line.trim());
    if (!m) continue;
    const list = m[2].replace(/\(.*$/, "").trim();
    scales.set(
      m[1],
      list.split("/").map((v) => v.trim()).filter(Boolean)
    );
  }
  return scales;
}

/** Every `<factor>: "Level"` pair in the classifier's training examples. */
function classifierExampleLevels(): string[] {
  const src = read("lib/compute/classify-factors.ts");
  const start = src.indexOf("const TRAINING_EXAMPLES");
  const block = src.slice(start, src.indexOf("];", start));
  const out: string[] = [];
  const re = new RegExp(`(?:${FACTOR_COLUMNS.join("|")}): "([^"]+)"`, "g");
  for (const m of block.matchAll(re)) out.push(m[1]);
  return out;
}

/** The levels the classifier writes for a bond or cash fund (`"X", // <factor>` lines). */
function classifierDefaultLevels(): string[] {
  const src = read("lib/compute/classify-factors.ts");
  const out: string[] = [];
  const re = new RegExp(`"([^"]+)",\\s*//\\s*(?:${FACTOR_COLUMNS.join("|")})\\b`, "g");
  for (const m of src.matchAll(re)) out.push(m[1]);
  // The ternary line: isBond ? "High" : "Low",    // interest_rate_sensitive
  for (const m of src.matchAll(/\? "([^"]+)" : "([^"]+)",\s*\/\/\s*interest_rate_sensitive/g)) out.push(m[1], m[2]);
  return out;
}

/** The demo seed's factor rows (scripts/seed-demo.ts, section 11). */
function demoSeedLevels(): string[] {
  const src = read("scripts/seed-demo.ts");
  const start = src.indexOf("const factors: Record<string, string[]> = {");
  expect(start, "seed-demo lost its factor block").toBeGreaterThan(-1);
  const block = src.slice(start, src.indexOf("};", start));
  const out: string[] = [];
  for (const row of block.matchAll(/:\s*\[([^\]]+)\]/g)) {
    for (const v of row[1].matchAll(/"([^"]+)"/g)) out.push(v[1]);
  }
  return out;
}

describe("FACTOR_TOP_TIER_LEVELS (ruling B-R2)", () => {
  it("is exactly High, Very High, International and Yes", () => {
    expect([...FACTOR_TOP_TIER_LEVELS].sort()).toEqual(["High", "International", "Very High", "Yes"]);
    expect(isFactorTopTier("International")).toBe(true);
    expect(isFactorTopTier("Yes")).toBe(true);
    expect(isFactorTopTier("Very High")).toBe(true);
    expect(isFactorTopTier("High")).toBe(true);
    expect(isFactorTopTier("Moderate")).toBe(false);
    expect(isFactorTopTier("Unknown")).toBe(false);
    expect(isFactorTopTier(NOT_APPLICABLE_LEVEL)).toBe(false);
    expect(isFactorTopTier(null)).toBe(false);
    expect(isFactorTopTier(undefined)).toBe(false);
  });

  it("the top tier and the below list do not overlap", () => {
    for (const level of FACTOR_TOP_TIER_LEVELS) expect(FACTOR_BELOW_TOP_TIER_LEVELS.has(level)).toBe(false);
  });

  it("the classifier's scales cover every factor, and the crypto scale tops out at Very High", () => {
    const scales = classifierScaleLevels();
    expect([...scales.keys()].sort()).toEqual([...FACTOR_COLUMNS].sort());
    expect(scales.get("crypto_adjacent")).toEqual(["No", "Moderate", "Very High"]);
    expect(scales.get("international_exposure")).toContain("International");
  });

  it("every level any writer or the display vocabulary can produce is classified", () => {
    const all = new Set<string>([
      ...STANDARD_LEVELS,
      ...[...classifierScaleLevels().values()].flat(),
      ...classifierExampleLevels(),
      ...classifierDefaultLevels(),
      ...demoSeedLevels(),
      ...Object.keys(LEVEL_COLORS),
      ...Object.keys(FACTOR_SORT_RANK),
    ]);
    // The walkers found real content (a parse that silently returns nothing
    // would make this test vacuous).
    expect(classifierExampleLevels().length).toBeGreaterThan(50);
    expect(classifierDefaultLevels().length).toBeGreaterThanOrEqual(9);
    expect(demoSeedLevels().length).toBeGreaterThan(50);

    const unclassified = [...all].filter(
      (level) => !FACTOR_TOP_TIER_LEVELS.has(level) && !FACTOR_BELOW_TOP_TIER_LEVELS.has(level)
    );
    expect(unclassified, "a level is neither top tier nor listed below it").toEqual([]);
  });

  it("every strip factor's own scale has at least one top-tier level", () => {
    const scales = classifierScaleLevels();
    for (const factor of STRIP_FACTORS) {
      expect(scales.get(factor)!.some(isFactorTopTier), factor).toBe(true);
    }
  });
});

describe("STRIP_FACTORS (ruling B-R3)", () => {
  it("is FACTOR_COLUMNS minus Growth vs Value, in FACTOR_COLUMNS order", () => {
    expect(STRIP_FACTORS).toEqual(FACTOR_COLUMNS.filter((f) => f !== "growth_vs_value"));
    expect(STRIP_FACTORS).toHaveLength(8);
    expect(STRIP_FACTORS).not.toContain("growth_vs_value");
  });
});
