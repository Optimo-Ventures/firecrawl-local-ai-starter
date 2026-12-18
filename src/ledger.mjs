// Rolling 31-day credit ledger backed by Node's built-in SQLite (node:sqlite).
// Stores only timestamp, action, reserved credits, actual credits and status.
// It never stores URLs, search queries, page content or API keys.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const WINDOW_DAYS = 31;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000;
// A reservation older than this is treated as abandoned (e.g. the process was killed mid-request).
const STALE_RESERVATION_MS = 10 * 60 * 1000;

export class CreditCapError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "CreditCapError";
    this.code = "CREDIT_CAP";
    Object.assign(this, details);
  }
}

export class CreditLedger {
  /**
   * @param {{ path?: string, cap?: number, now?: () => number }} [opts]
   */
  constructor({ path = ".firecrawl-ledger.sqlite", cap = 800, now = () => Date.now() } = {}) {
    if (!Number.isFinite(cap) || cap < 0) throw new Error("MONTHLY_CREDIT_CAP must be a non-negative number");
    this.path = path;
    this.cap = cap;
    this.now = now;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS credit_log (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT," +
        "ts INTEGER NOT NULL," +
        "action TEXT NOT NULL," +
        "reserved INTEGER NOT NULL," +
        "credits INTEGER," +
        "status TEXT NOT NULL" + // reserved | ok | error | released
        ")"
    );
  }

  /** Credits counted against the cap in the rolling window: settled credits + live reservations. */
  used() {
    const since = this.now() - WINDOW_MS;
    const staleBefore = this.now() - STALE_RESERVATION_MS;
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved ELSE COALESCE(credits, 0) END), 0) AS used " +
          "FROM credit_log WHERE ts >= ? AND NOT (status = 'reserved' AND ts < ?)"
      )
      .get(since, staleBefore);
    return Number(row.used);
  }

  remaining() {
    return Math.max(0, this.cap - this.used());
  }

  /**
   * Reserve estimated credits BEFORE a paid call. Throws CreditCapError (without inserting a charge)
   * if the reservation would push the rolling total over the cap.
   */
  reserve(action, estimate) {
    if (!Number.isInteger(estimate) || estimate < 0) throw new Error("estimate must be a non-negative integer");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const used = this.used();
      if (used + estimate > this.cap) {
        this.db.exec("ROLLBACK");
        throw new CreditCapError(
          "Monthly credit cap reached: " + used + " of " + this.cap + " credits used in the last " + WINDOW_DAYS +
            " days; this " + action + " needs up to " + estimate + ". Refusing before spending.",
          { used, cap: this.cap, estimate }
        );
      }
      const res = this.db
        .prepare("INSERT INTO credit_log (ts, action, reserved, credits, status) VALUES (?, ?, ?, NULL, 'reserved')")
        .run(this.now(), action, estimate);
      this.db.exec("COMMIT");
      return Number(res.lastInsertRowid);
    } catch (err) {
      if (!(err instanceof CreditCapError)) {
        try { this.db.exec("ROLLBACK"); } catch {}
      }
      throw err;
    }
  }

  /**
   * Settle a reservation after the call.
   * @param {number} id
   * @param {{ credits?: number|null, status: "ok"|"error"|"released" }} result
   *   credits: actual credits reported by the API, or null/undefined to keep the (conservative) estimate.
   */
  settle(id, { credits, status }) {
    const value = credits === null || credits === undefined ? null : Math.max(0, Math.ceil(Number(credits)));
    if (value === null) {
      this.db.prepare("UPDATE credit_log SET credits = reserved, status = ? WHERE id = ?").run(status, id);
    } else {
      this.db.prepare("UPDATE credit_log SET credits = ?, status = ? WHERE id = ?").run(value, status, id);
    }
  }

  /** Per-action summary for the rolling window. */
  summary() {
    const since = this.now() - WINDOW_MS;
    const rows = this.db
      .prepare(
        "SELECT action, COUNT(*) AS calls, COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved ELSE COALESCE(credits, 0) END), 0) AS credits " +
          "FROM credit_log WHERE ts >= ? GROUP BY action ORDER BY action"
      )
      .all(since);
    return {
      windowDays: WINDOW_DAYS,
      cap: this.cap,
      used: this.used(),
      remaining: this.remaining(),
      byAction: rows.map((r) => ({ action: r.action, calls: Number(r.calls), credits: Number(r.credits) })),
    };
  }

  /** Raw rows, for tests/inspection. Contains no URLs or secrets by design. */
  rows() {
    return this.db.prepare("SELECT id, ts, action, reserved, credits, status FROM credit_log ORDER BY id").all();
  }

  close() {
    this.db.close();
  }
}
