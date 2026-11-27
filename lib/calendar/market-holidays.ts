/**
 * US equity-market (NYSE/Nasdaq) full-day holiday calendar — single source of
 * truth for "is the market closed today" gating of automated emails.
 *
 * Verified 2026-05-29 against the official NYSE 2026 trading calendar
 * (nyse.com `ICE_NYSE_2026_Yearly_Trading_Calendar.pdf`) and cross-checked
 * against Kiplinger / Fidelity / AARP. 2027 from the NYSE 2025–2027 announcement
 * plus federal observance rules (Sat holiday → preceding Fri; Sun → following Mon).
 *
 * 2024-2025 were added 2026-11-27 from the ICE/NYSE Group release of 2023-11-10
 * (nyse.com no longer shows those years), plus the unscheduled 2025-01-09 closure
 * from the ICE release of 2024-12-30; sources sit beside the entries.
 *
 * IMPORTANT (verify-external-truth rule): re-verify against
 * nyse.com/markets/hours-calendars before extending past 2027. The classic trap
 * is the observed-day shift — e.g. Jul 4 2026 is a Saturday, so the FULL closure
 * is Fri Jul 3 (Thu Jul 2 is NOT a holiday). An earlier note here called Jul 2
 * 2026 a 1pm early close; the NYSE hours page read on 2026-11-24 lists no early
 * close in July 2026, so that is UNCONFIRMED and it is not in NYSE_EARLY_CLOSES.
 *
 * Only FULL-day closures belong in NYSE_FULL_CLOSURES. Early-close (1pm) days
 * keep the market OPEN, so emails still send and isMarketClosed is false on
 * them; they live apart, in NYSE_EARLY_CLOSES (read only by the quote's session
 * label, lib/calendar/market-session.ts).
 */

import { addDays } from "@/lib/calendar/date-utils";

/** YYYY-MM-DD strings the NYSE is fully closed. Keep sorted by date. */
export const NYSE_FULL_CLOSURES: readonly string[] = [
  // ── 2024 ──
  // Source: ICE/NYSE Group release "NYSE Group Announces 2024, 2025 and 2026
  // Holiday and Early Closings Calendar" (2023-11-10), read 2026-11-27:
  // https://ir.theice.com/press/news-details/2023/NYSE-Group-Announces-2024-2025-and-2026-Holiday-and-Early-Closings-Calendar/default.aspx
  // nyse.com's hours page no longer shows 2024-2025. Cross-checked read-only
  // against stored SPY daily bars (no bar on any of these days).
  "2024-01-01", // New Year's Day
  "2024-01-15", // Martin Luther King, Jr. Day
  "2024-02-19", // Washington's Birthday (Presidents Day)
  "2024-03-29", // Good Friday
  "2024-05-27", // Memorial Day
  "2024-06-19", // Juneteenth
  "2024-07-04", // Independence Day
  "2024-09-02", // Labor Day
  "2024-11-28", // Thanksgiving Day
  "2024-12-25", // Christmas Day
  // ── 2025 ── (same release as 2024, plus the one unscheduled closure below)
  "2025-01-01", // New Year's Day
  "2025-01-09", // National Day of Mourning (former President Carter). Unscheduled:
  // ICE release 2024-12-30, https://ir.theice.com/press/news-details/2024/The-New-York-Stock-Exchange-Will-Close-Markets-on-January-9-to-Honor-the-Passing-of-Former-President-Jimmy-Carter-on-National-Day-of-Mourning/default.aspx
  // (found because SPY had no bar that day).
  "2025-01-20", // Martin Luther King, Jr. Day
  "2025-02-17", // Washington's Birthday (Presidents Day)
  "2025-04-18", // Good Friday
  "2025-05-26", // Memorial Day
  "2025-06-19", // Juneteenth
  "2025-07-04", // Independence Day
  "2025-09-01", // Labor Day
  "2025-11-27", // Thanksgiving Day
  "2025-12-25", // Christmas Day
  // ── 2026 ──
  "2026-01-01", // New Year's Day
  "2026-01-19", // Martin Luther King, Jr. Day
  "2026-02-16", // Washington's Birthday (Presidents Day)
  "2026-04-03", // Good Friday
  "2026-05-25", // Memorial Day
  "2026-06-19", // Juneteenth
  "2026-07-03", // Independence Day (observed — Jul 4 is Saturday)
  "2026-09-07", // Labor Day
  "2026-11-26", // Thanksgiving Day
  "2026-12-25", // Christmas Day
  // ── 2027 ──
  "2027-01-01", // New Year's Day
  "2027-01-18", // Martin Luther King, Jr. Day
  "2027-02-15", // Washington's Birthday (Presidents Day)
  "2027-03-26", // Good Friday
  "2027-05-31", // Memorial Day
  "2027-06-18", // Juneteenth (observed — Jun 19 is Saturday)
  "2027-07-05", // Independence Day (observed — Jul 4 is Sunday)
  "2027-09-06", // Labor Day
  "2027-11-25", // Thanksgiving Day
  "2027-12-24", // Christmas Day (observed — Dec 25 is Saturday)
];

/**
 * YYYY-MM-DD → the Eastern close time ("HH:MM") of an NYSE EARLY close. The
 * market is OPEN on these days (isMarketClosed is false); the session just
 * ends early. Source: the same NYSE calendar (nyse.com/markets/hours-calendars,
 * read 2026-11-24 for 2026-2027; three early closes listed, all at 13:00).
 * Never add a derived date: only one read off the NYSE page. Mac-only (no
 * Worker mirror: nothing in the Worker reads a session close).
 */
export const NYSE_EARLY_CLOSES: Readonly<Record<string, string>> = Object.freeze({
  // ── 2026 ──
  "2026-11-27": "13:00", // Day after Thanksgiving
  "2026-12-24": "13:00", // Christmas Eve
  // ── 2027 ──
  "2027-11-26": "13:00", // Day after Thanksgiving
});

/**
 * The years NYSE_EARLY_CLOSES is verified for (every early close of these
 * years is listed, so an unlisted day in them is a full session). Extend this
 * list and NYSE_EARLY_CLOSES TOGETHER, from the NYSE calendar only.
 */
export const NYSE_EARLY_CLOSE_YEARS: readonly number[] = Object.freeze([2026, 2027]);

/** The Eastern close time of a listed early-close day, or null on any other day. */
export function earlyCloseTime(date: string): string | null {
  return Object.prototype.hasOwnProperty.call(NYSE_EARLY_CLOSES, date) ? NYSE_EARLY_CLOSES[date] : null;
}

/**
 * The span NYSE_FULL_CLOSURES lists completely (every full closure of these
 * years is in it). Extend with the list, from the NYSE calendar only.
 */
const CLOSURES_COVERED_FROM = "2024-01-01";
const CLOSURES_COVERED_TO = "2027-12-31";

/**
 * True when every date from `from` through `to` (YYYY-MM-DD, inclusive) lies in
 * the span whose closures are fully listed. Outside it a weekday may be a
 * holiday this file does not know, so a caller that needs the next trading day
 * must refuse rather than guess.
 */
export function nyseClosuresCover(from: string, to: string): boolean {
  const lo = from < to ? from : to;
  const hi = from < to ? to : from;
  return lo >= CLOSURES_COVERED_FROM && hi <= CLOSURES_COVERED_TO;
}

const HOLIDAY_SET = new Set(NYSE_FULL_CLOSURES);

/** True if the given YYYY-MM-DD (ET market date) is a full-day NYSE closure. */
export function isMarketHoliday(date: string): boolean {
  return HOLIDAY_SET.has(date);
}

/** Saturday/Sunday check on a YYYY-MM-DD (noon-anchored to avoid TZ drift). */
function isWeekend(date: string): boolean {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

/** True when the market is closed all day: weekend OR a full holiday. */
export function isMarketClosed(date: string): boolean {
  return isWeekend(date) || isMarketHoliday(date);
}

/** The next date strictly after `date` on which the market is open. */
export function nextTradingDay(date: string): string {
  let d = addDays(date, 1);
  let guard = 0;
  while (isMarketClosed(d) && guard++ < 14) d = addDays(d, 1);
  return d;
}

/**
 * The latest date strictly before `date` on which the market was open.
 * Mirror of `nextTradingDay`; pure. Used to date a reading taken before the
 * open (it describes the previous session's close).
 */
export function previousTradingDay(date: string): string {
  let d = addDays(date, -1);
  let guard = 0;
  while (isMarketClosed(d) && guard++ < 14) d = addDays(d, -1);
  return d;
}

/**
 * Whether the weekly week-ahead briefing should send TODAY, given holiday
 * shifting. The briefing normally goes out Sunday; when the upcoming Monday is
 * a market holiday the trading week starts Tuesday, so we defer the briefing to
 * that Monday instead (so it covers the real week, not a closed day).
 *
 *  - Sunday: send unless the next Monday is a holiday (then defer to Monday).
 *  - Monday: send ONLY if that Monday is itself a holiday (Sunday was skipped).
 *  - Any other day: never.
 */
export function shouldSendBriefingToday(today: string): boolean {
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
  if (dow === 0) return !isMarketHoliday(addDays(today, 1)); // Sunday
  if (dow === 1) return isMarketHoliday(today); // Monday
  return false;
}
