import { stat } from "node:fs/promises";
import { getDb, getDbPath } from "../db/index.js";

// Snapshot the database size and key row counts once per day so the admin
// research dashboard can show weekly growth deltas and longer-term trends.
const INTERVAL_MS = 24 * 60 * 60 * 1_000;

let _timer: ReturnType<typeof setTimeout> | null = null;
let _started = false;

/** Compute the live SQLite size (main + WAL + SHM) and key row counts. */
async function measure(): Promise<{
  sizeMb: number; totalRows: number; postCount: number; authorCount: number; tableCount: number;
}> {
  const db = getDb();
  const dbPath = getDbPath();

  let bytes = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try { bytes += (await stat(dbPath + suffix)).size; } catch { /* WAL/SHM may be absent */ }
  }

  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  ).all() as { name: string }[];

  let totalRows = 0;
  for (const t of tables) {
    // table names come from sqlite_master (no user input) — safe to interpolate, quoted
    totalRows += (db.prepare(`SELECT COUNT(*) AS n FROM "${t.name}"`).get() as { n: number }).n;
  }

  const postCount   = (db.prepare("SELECT COUNT(*) AS n FROM vb_posts").get() as { n: number })?.n ?? 0;
  const authorCount = (db.prepare("SELECT COUNT(*) AS n FROM vb_post_scan_log").get() as { n: number })?.n ?? 0;

  return {
    sizeMb: Math.round((bytes / 1024 / 1024) * 10) / 10,
    totalRows,
    postCount,
    authorCount,
    tableCount: tables.length,
  };
}

export async function runDbMetricsSampler(log: typeof console = console): Promise<void> {
  const db      = getDb();
  const dateStr = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

  const m = await measure();

  // Upsert today's snapshot — last write of the day wins.
  db.prepare(`
    INSERT OR REPLACE INTO vb_db_metrics_history
      (date_str, size_mb, total_rows, post_count, author_count, table_count, sampled_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(dateStr, m.sizeMb, m.totalRows, m.postCount, m.authorCount, m.tableCount);

  log.info(`[DbMetricsSampler] ${dateStr}: ${m.sizeMb} MB · ${m.totalRows} rows · ${m.postCount} posts · ${m.authorCount} authors`);
}

export function startDbMetricsSampler(log: typeof console = console): void {
  if (_started) return;
  _started = true;

  function schedule(): void {
    _timer = setTimeout(async () => {
      try { await runDbMetricsSampler(log); } catch (err) { log.warn("[DbMetricsSampler] error:", err); }
      schedule();
    }, INTERVAL_MS);
  }

  // Run immediately on startup, then daily
  runDbMetricsSampler(log).catch(err => log.warn("[DbMetricsSampler] initial run error:", err));
  schedule();
  log.info("[DbMetricsSampler] Started — sampling once per day");
}

export function stopDbMetricsSampler(): void {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _started = false;
}
