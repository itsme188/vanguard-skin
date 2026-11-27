/**
 * Review M3 (2026-11-27): the manual Prices refresh says WHY nothing was
 * updated when the live-write gate skipped it (after 20:00 Eastern, or a
 * closed market day), using the shared words in
 * lib/ui/live-write-skip-message.ts. Synthetic; the broker is mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  fetchSnapshotPrices: vi.fn(async (): Promise<Array<{ price: number | null; error?: string }>> => []),
  computeDailyValuations: vi.fn(() => {}),
}));

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/tws/snapshot", () => ({ fetchSnapshotPrices: mocks.fetchSnapshotPrices }));
vi.mock("@/lib/tws/historical", () => ({
  fetchHistoricalPrices: vi.fn(async () => []),
  getRateLimiterStatus: vi.fn(() => ({})),
}));
vi.mock("@/lib/compute/daily-valuation", () => ({ computeDailyValuations: mocks.computeDailyValuations }));

import { POST } from "@/app/api/tws/prices/route";

async function completeData(): Promise<Record<string, unknown>> {
  const req = new Request("http://localhost/api/tws/prices", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "snapshot" }),
  }) as unknown as NextRequest;
  const text = await (await POST(req)).text();
  const events = text
    .split("\n\n")
    .map((chunk) => chunk.replace(/^data: /, "").trim())
    .filter((chunk) => chunk !== "" && chunk !== "[DONE]")
    .map((chunk) => JSON.parse(chunk) as { complete?: boolean; data?: Record<string, unknown> });
  const done = events.find((e) => e.complete);
  if (!done?.data) throw new Error("no complete event");
  return done.data;
}

describe("POST /api/tws/prices snapshot: a gate skip explains itself", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mocks.fetchSnapshotPrices.mockReset();
    mocks.fetchSnapshotPrices.mockResolvedValue([]);
  });
  afterEach(() => vi.useRealTimers());

  it("after 20:00 Eastern on a trading day", async () => {
    vi.setSystemTime(new Date("2026-12-09T02:00:00Z")); // Tue 2026-12-08 21:00 Eastern
    const data = await completeData();
    expect(data.pricesUpdated).toBe(0);
    expect(data.skippedReason).toBe("after_trade_date_rollover");
    expect(data.skipMessage).toBe(
      "After 8 PM Eastern: nothing dated today stored (overnight trades count toward the next trade date)",
    );
  });

  it("on a closed market day, with the 2026-10-26 wording", async () => {
    vi.setSystemTime(new Date("2026-12-12T17:00:00Z")); // Saturday noon Eastern
    const data = await completeData();
    expect(data.skippedReason).toBe("market_closed");
    expect(data.skipMessage).toBe("Market closed today: nothing dated today stored");
  });

  it("says nothing extra during the session", async () => {
    vi.setSystemTime(new Date("2026-12-08T19:00:00Z")); // Tue 14:00 Eastern
    mocks.fetchSnapshotPrices.mockResolvedValue([{ price: 100 }]);
    const data = await completeData();
    expect(data.pricesUpdated).toBe(1);
    expect(data.skippedReason).toBeNull();
    expect(data.skipMessage).toBeNull();
  });
});
