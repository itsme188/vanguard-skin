/**
 * Worker mirror of lib/calendar/market-holidays.ts — the Worker can't import
 * app code, so this is a self-contained copy. The two lists MUST stay in sync;
 * test/market-holidays.test.ts pins the array so a drift fails CI.
 *
 * Verified 2026-05-29 against the NYSE 2026 trading calendar. Only FULL-day
 * closures belong here (early-close days keep the market open → emails send).
 * 2024-2025 entries (added 2026-11-27) come from the ICE/NYSE Group release of
 * 2023-11-10, plus the unscheduled 2025-01-09 closure (ICE release 2024-12-30);
 * full sources are beside the Mac copy.
 * Re-verify against nyse.com/markets/hours-calendars before extending past 2027.
 */

/** YYYY-MM-DD strings the NYSE is fully closed. Keep in sync with the Mac copy. */
export const NYSE_FULL_CLOSURES: readonly string[] = [
  // ── 2024 ── (ICE/NYSE Group release 2023-11-10; see the Mac copy for sources)
  "2024-01-01", "2024-01-15", "2024-02-19", "2024-03-29", "2024-05-27",
  "2024-06-19", "2024-07-04", "2024-09-02", "2024-11-28", "2024-12-25",
  // ── 2025 ── (includes the unscheduled 2025-01-09 National Day of Mourning)
  "2025-01-01", "2025-01-09", "2025-01-20", "2025-02-17", "2025-04-18",
  "2025-05-26", "2025-06-19", "2025-07-04", "2025-09-01", "2025-11-27", "2025-12-25",
  // ── 2026 ──
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
  "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  // ── 2027 ──
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
];

const HOLIDAY_SET = new Set(NYSE_FULL_CLOSURES);

export function isMarketHoliday(date: string): boolean {
  return HOLIDAY_SET.has(date);
}

/** Add whole days to a YYYY-MM-DD, noon-UTC anchored so slice(0,10) is stable. */
function addDaysISO(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function isWeekend(date: string): boolean {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

export function isMarketClosed(date: string): boolean {
  return isWeekend(date) || isMarketHoliday(date);
}

/**
 * Whether the weekly briefing should send today, with holiday shifting.
 *  - Sunday: send unless the next Monday is a holiday (defer to Monday).
 *  - Monday: send only if that Monday is itself a holiday (Sunday was skipped).
 *  - else: never.
 */
export function shouldSendBriefingToday(today: string): boolean {
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  if (dow === 0) return !isMarketHoliday(addDaysISO(today, 1));
  if (dow === 1) return isMarketHoliday(today);
  return false;
}
