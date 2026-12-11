/**
 * Full-sync security classification (Analysis diagnostics, Phase A, R6).
 *
 * Runs the static pass, then asks the AI about held-now securities that are
 * still unclassified, at most once per security per Eastern day. The throttle
 * lives in the `settings` row `security_classify_ai_attempts` as
 * `{ day, ids }`. A pass that sent ids and failed completely records nothing,
 * so the next full sync tries again. The Auto-Classify button does not use
 * this module (an explicit click is never throttled).
 */

import type Database from "better-sqlite3";
import { todayET } from "@/lib/calendar/date-utils";
import {
  classifySecurities,
  classifyUnresolvedWithClaude,
  heldNowSecurities,
} from "@/lib/compute/classify-securities";

export const SECURITY_CLASSIFY_ATTEMPTS_KEY = "security_classify_ai_attempts";

export interface SecurityClassifySyncResult {
  staticClassified: number;
  aiClassified: number;
  skippedByThrottle: number;
  errors: string[];
}

function readAttemptedToday(db: Database.Database, today: string): Set<number> {
  const row = db
    .prepare(`SELECT value FROM settings WHERE key = ?`)
    .get(SECURITY_CLASSIFY_ATTEMPTS_KEY) as { value: string } | undefined;
  if (!row) return new Set();
  try {
    const parsed = JSON.parse(row.value) as { day?: unknown; ids?: unknown };
    if (parsed.day !== today || !Array.isArray(parsed.ids)) return new Set();
    return new Set(parsed.ids.filter((n): n is number => typeof n === "number"));
  } catch {
    return new Set();
  }
}

function writeAttempted(db: Database.Database, today: string, ids: Set<number>): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(SECURITY_CLASSIFY_ATTEMPTS_KEY, JSON.stringify({ day: today, ids: [...ids] }));
}

export async function runSecurityClassifySync(
  db: Database.Database,
  opts: { today?: string } = {},
): Promise<SecurityClassifySyncResult> {
  const today = opts.today ?? todayET();
  const staticResult = classifySecurities(db);

  // Same held rule the AI pass applies itself (one copy, exported from there).
  const held = heldNowSecurities(db);
  const heldUnresolved = staticResult.unresolved.filter((s) => held.has(s.id));
  const attempted = readAttemptedToday(db, today);
  const toSend = heldUnresolved.filter((s) => !attempted.has(s.id));
  const skippedByThrottle = heldUnresolved.length - toSend.length;

  if (toSend.length === 0) {
    return {
      staticClassified: staticResult.classified,
      aiClassified: 0,
      skippedByThrottle,
      errors: [],
    };
  }

  const ai = await classifyUnresolvedWithClaude(db, toSend);

  // Every batch failed: record nothing so the next full sync retries.
  const allFailed = ai.errors.length > 0 && ai.classified === 0;
  if (!allFailed) {
    for (const s of toSend) attempted.add(s.id);
    writeAttempted(db, today, attempted);
  }

  return {
    staticClassified: staticResult.classified,
    aiClassified: ai.classified,
    skippedByThrottle,
    errors: ai.errors,
  };
}
