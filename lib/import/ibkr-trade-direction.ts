import { parseExecutionStamp, tradeDateOfExecution } from "@/lib/calendar/trade-date-rollover";

/** Broker evidence retained in the existing notes field; source keys never change. */
const PREFIX = "IBKR trade direction: ";
const EXECUTION_TIME_PREFIX = "IBKR execution time: ";
const EXECUTION_TIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

export interface IbkrTradeDirection {
  open: boolean;
  close: boolean;
  time: string;
}

export function ibkrTradeDirectionNote(code: string, dateTime: string): string | undefined {
  const codes = code.split(";").map((c) => c.trim());
  const open = codes.includes("O");
  const close = codes.includes("C");
  if (!open && !close) return undefined;
  const time = /^(\d{4}-\d{2}-\d{2}),?\s+(\d{2}:\d{2}:\d{2})$/.exec(dateTime);
  return PREFIX + JSON.stringify({ open, close, time: time ? `${time[1]} ${time[2]}` : "" });
}

export function readIbkrTradeDirection(notes: string | null | undefined): IbkrTradeDirection | null {
  const line = notes?.split("\n").find((s) => s.startsWith(PREFIX));
  if (!line) return null;
  try {
    const value: unknown = JSON.parse(line.slice(PREFIX.length));
    if (value == null || typeof value !== "object") return null;
    if (!("open" in value) || typeof value.open !== "boolean" ||
        !("close" in value) || typeof value.close !== "boolean" ||
        !("time" in value) || typeof value.time !== "string" ||
        (!value.open && !value.close) ||
        (value.time !== "" && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value.time))) return null;
    return { open: value.open, close: value.close, time: value.time };
  } catch {
    return null;
  }
}

/**
 * The broker's clock stamp, kept on EVERY Trades row whatever its O/C code:
 * an evening fill is dated on the next trade date, so this line is the only
 * place its execution time (and clock date) survives. Undefined when the
 * stamp cannot be read.
 */
export function ibkrExecutionTimeNote(dateTime: string): string | undefined {
  const stamp = parseExecutionStamp(dateTime);
  return stamp ? `${EXECUTION_TIME_PREFIX}${stamp.date} ${stamp.time}` : undefined;
}

/**
 * "YYYY-MM-DD HH:MM:SS" (the broker's clock, not the trade date). Reads the
 * execution-time line first, then a direction note's `time` for rows imported
 * before the line existed; null when neither carries a usable stamp.
 */
export function readIbkrExecutionTime(notes: string | null | undefined): string | null {
  const line = notes?.split("\n").find((s) => s.startsWith(EXECUTION_TIME_PREFIX));
  if (line) {
    const value = line.slice(EXECUTION_TIME_PREFIX.length).trim();
    if (EXECUTION_TIME_RE.test(value) && parseExecutionStamp(value)) return value;
  }
  const direction = readIbkrTradeDirection(notes);
  return direction && direction.time !== "" ? direction.time : null;
}

/**
 * The ONE same-date replay key for a trade (plan ruling D5), read by the lot
 * engine, the trade-review replay copy and the mixed-trade repair. Compare it
 * only between events of the same trade date:
 *   "0"           no usable time, an opening (first)
 *   "1 <stamp>"   a fill from an earlier calendar day that IBKR booked to this
 *                 trade date (an evening or closed-day fill), by full stamp
 *   "2 <stamp>"   a fill stamped on the trade date itself, by full stamp; a
 *                 legacy evening row still dated on its clock day lands here
 *   "3"           no usable time, a close (last)
 * A stamp that belongs to neither this date nor a rollover onto it counts as
 * no usable time.
 *
 * Ruling R-F1 (2026-11-27, amends D5): phases 1 and 2 need DIRECTION
 * EVIDENCE (an "IBKR trade direction:" note with open or close true). A row
 * without it always takes phase 0 or 3, whatever execution time it carries:
 * buys first and sells last is the engine's long-standing safe order when
 * the side of a fill is unknown, and the execution-time line on a no-code
 * row (every new Trades row, and stored rows after the overnight repair)
 * must not change how history replays. Callers read a row through
 * `ibkrTradeOrderKeyOfNotes`, which supplies `hasDirection`.
 */
export function ibkrTradeOrderKey(
  executionTime: string | null,
  tradeDate: string,
  opening: boolean,
  hasDirection: boolean,
): string {
  const noTime = opening ? "0" : "3";
  if (!hasDirection || executionTime == null) return noTime;
  const stamp = parseExecutionStamp(executionTime);
  if (!stamp) return noTime;
  const full = `${stamp.date} ${stamp.time}`;
  if (stamp.date === tradeDate) return `2 ${full}`;
  if (stamp.date < tradeDate) {
    const rolled = tradeDateOfExecution(full);
    if ("tradeDate" in rolled && rolled.tradeDate === tradeDate) return `1 ${full}`;
  }
  return noTime;
}

/**
 * The replay key of a stored row, read from its notes: the execution time
 * (`readIbkrExecutionTime`) counts only when the notes carry direction
 * evidence (`readIbkrTradeDirection`, ruling R-F1). The lot engine, the
 * trade-review replay copy and the mixed-trade repair all call this.
 */
export function ibkrTradeOrderKeyOfNotes(notes: string | null | undefined, tradeDate: string, opening: boolean): string {
  return ibkrTradeOrderKey(readIbkrExecutionTime(notes), tradeDate, opening, readIbkrTradeDirection(notes) !== null);
}

/** True when a key is phase 0 or 3: the trade carries no usable time for its date. */
export function isUntimedTradeOrderKey(key: string): boolean {
  return key === "0" || key === "3";
}
