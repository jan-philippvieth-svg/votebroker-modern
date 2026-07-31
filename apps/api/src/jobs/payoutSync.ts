/**
 * Payout Sync Job (A + C)
 * ========================
 * A) Rebuilds vb_vote_outcomes for all active users via get_account_history
 *    (curation_reward ops) → fills realized_sp / realized_at.
 * C) Cross-updates vb_global_vote_outcomes.realized_curation_sp from
 *    vb_vote_outcomes after rebuild, and fetches post_final_payout_sbd
 *    via get_content for posts that are > 7 days old.
 *
 * Two schedules:
 *   - incremental, hourly at :20 — sections A (48h window only), A→C, D, E, F.
 *     Keeps realized_sp and the estimate columns fresh within the current day.
 *     Without it, everything voted or paid out after the daily run stays
 *     invisible until the next 04:00 UTC tick: the dashboard reads those
 *     columns, so "today" reads as a fraction of its real value.
 *   - full, daily at 04:00 UTC — all of the above plus section C, the
 *     post_final_payout_sbd backlog drain (up to 200 get_content calls).
 * Plus one incremental run on startup (background, non-blocking).
 */

import { rebuildVoteOutcomes } from "../chain/rebuildVoteOutcomes.js";
import { enrichCurationEstimates } from "../chain/globalVoteOutcomes.js";
import { createSteemClient } from "../chain/steemBroadcaster.js";
import { upsertPostOutcome, syncPostOutcomesFromGvo } from "../chain/postOutcomes.js";
import { backfillModelPredictions } from "../chain/modelPredictions.js";
import { getDb } from "../db/index.js";

const RUN_HOUR_UTC   = 4;
const RUN_MINUTE_UTC = 0;
const RATE_MS        = 120;

// Hourly incremental tick. :20 keeps it clear of the 04:00 full run and of the
// CoPilot's :00/:30 ticks, so the two never contend for the Steem nodes.
const INCREMENTAL_MINUTE_UTC = 20;

// History window for the incremental chain scan. Comfortably wider than the
// gap between two hourly ticks, so a skipped or failed run self-heals on the
// next one instead of leaving a permanent hole in realized_sp.
const INCREMENTAL_WINDOW_MS = 48 * 3600 * 1000;

let _fullTimer: ReturnType<typeof setTimeout> | null = null;
let _incTimer:  ReturnType<typeof setTimeout> | null = null;
let _running  = false;
let _started  = false;

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

export async function runPayoutSync(
  log: typeof console = console,
  opts: { chainScan?: boolean; mode?: "full" | "incremental" } = {},
): Promise<void> {
  const incremental = opts.mode === "incremental";
  const tag         = incremental ? "[PayoutSync:hourly]" : "[PayoutSync]";

  // Shared guard: an hourly tick that lands while the full run is still going
  // skips rather than double-scanning. The next tick picks it up.
  if (_running) { log.info(`${tag} Already running, skipping`); return; }
  _running = true;

  try {
    const db = getDb();

    // ── A) Rebuild vb_vote_outcomes for all voters (chain scan) ────────────
    // Incremental runs scan only the last INCREMENTAL_WINDOW_MS of history —
    // enough to catch every payout since the previous tick at a fraction of the
    // full scan's page count. The daily run still walks back to the first vote.
    if (opts.chainScan !== false) {
      const users = db.prepare(
        "SELECT DISTINCT voter FROM vb_global_vote_outcomes ORDER BY voter"
      ).all() as Array<{ voter: string }>;

      log.info(`${tag} Rebuilding curation rewards for ${users.length} user(s)`
        + (incremental ? ` (last ${INCREMENTAL_WINDOW_MS / 3_600_000}h)` : " (full history)"));

      const rebuildOpts = incremental ? { sinceMs: INCREMENTAL_WINDOW_MS } : {};

      for (const { voter } of users) {
        try {
          const report = await rebuildVoteOutcomes(voter, log, rebuildOpts);
          log.info(`${tag} @${voter}: matched=${report.matched} pending=${report.pending}`);
        } catch (err) {
          log.warn({ err }, `${tag} rebuild failed for @${voter}`);
        }
      }
    } else {
      log.info(`${tag} Skipping chain scan (startup run) — scheduled run handles it`);
    }

    // ── A→C) Cross-update vb_global_vote_outcomes from vb_vote_outcomes ─────
    // realized_curation_sp
    db.prepare(`
      UPDATE vb_global_vote_outcomes
      SET realized_curation_sp = (
        SELECT vo.realized_sp
        FROM vb_vote_outcomes vo
        WHERE vo.username = vb_global_vote_outcomes.voter
          AND vo.author   = vb_global_vote_outcomes.author
          AND vo.permlink = vb_global_vote_outcomes.permlink
          AND vo.realized_sp IS NOT NULL
        LIMIT 1
      )
      WHERE realized_curation_sp IS NULL
        AND EXISTS (
          SELECT 1 FROM vb_vote_outcomes vo
          WHERE vo.username = vb_global_vote_outcomes.voter
            AND vo.author   = vb_global_vote_outcomes.author
            AND vo.permlink = vb_global_vote_outcomes.permlink
            AND vo.realized_sp IS NOT NULL
        )
    `).run();

    // realized_at
    db.prepare(`
      UPDATE vb_global_vote_outcomes
      SET realized_at = (
        SELECT vo.realized_at
        FROM vb_vote_outcomes vo
        WHERE vo.username = vb_global_vote_outcomes.voter
          AND vo.author   = vb_global_vote_outcomes.author
          AND vo.permlink = vb_global_vote_outcomes.permlink
          AND vo.realized_at IS NOT NULL
        LIMIT 1
      )
      WHERE realized_at IS NULL
        AND EXISTS (
          SELECT 1 FROM vb_vote_outcomes vo
          WHERE vo.username = vb_global_vote_outcomes.voter
            AND vo.author   = vb_global_vote_outcomes.author
            AND vo.permlink = vb_global_vote_outcomes.permlink
            AND vo.realized_at IS NOT NULL
        )
    `).run();

    const newlyRealized = (db.prepare(
      "SELECT COUNT(*) AS n FROM vb_global_vote_outcomes WHERE realized_curation_sp IS NOT NULL"
    ).get() as { n: number }).n;
    log.info(`${tag} Cross-update done — ${newlyRealized} rows now have realized_curation_sp`);

    // ── C) Fill post_final_payout_sbd for paid-out posts ────────────────────
    // Daily only: this is a backlog drain over posts already older than 7 days,
    // so it gains nothing from running hourly — and at up to 200 sequential
    // get_content calls it is by far the most expensive section.
    if (incremental) {
      log.info(`${tag} Skipping final-payout backfill (daily run handles it)`);
    } else {
      const unpaid = db.prepare(`
        SELECT DISTINCT author, permlink
        FROM vb_global_vote_outcomes
        WHERE voted_at < datetime('now', '-7 days')
          AND post_final_payout_sbd IS NULL
        ORDER BY voted_at ASC
        LIMIT 200
      `).all() as Array<{ author: string; permlink: string }>;

      log.info(`${tag} Fetching final payout for ${unpaid.length} posts`);

      const client = createSteemClient();
      const update = db.prepare(`
        UPDATE vb_global_vote_outcomes
        SET post_final_payout_sbd = ?
        WHERE author = ? AND permlink = ? AND post_final_payout_sbd IS NULL
      `);

      let finalUpdated = 0;
      for (const { author, permlink } of unpaid) {
        try {
          const post = await Promise.race([
            client.database.call("get_content", [author, permlink]),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("get_content timeout")), 8_000)),
          ]) as {
            author?:               string;
            created?:              string;     // ISO post creation time
            total_payout_value?:   string;    // author payout (SBD) — non-zero after payout
            curator_payout_value?: string;    // curator payout (SP expressed as SBD) — non-zero after payout
            pending_payout_value?: string;    // pre-payout total — zero after payout
            last_payout?:          string;    // ISO settlement time ("1970-..." before payout)
            net_votes?:            number;
            active_votes?:         unknown[];
          };

          if (!post?.author) {
            update.run(0, author, permlink); // post deleted/not found — mark with 0
            // Canonical post-outcome (Phase 1): record the resolution additively.
            upsertPostOutcome(db, { author, permlink, finalPayout: 0 });
            finalUpdated++;
            continue;
          }

          const authorSbd   = parseFloat(String(post.total_payout_value   ?? "0").split(" ")[0]) || 0;
          const curatorSbd  = parseFloat(String(post.curator_payout_value ?? "0").split(" ")[0]) || 0;
          const pendingSbd  = parseFloat(String(post.pending_payout_value ?? "0").split(" ")[0]) || 0;

          // post_pending_payout_sbd at vote time = author + curator combined.
          // post_final_payout_sbd must use the same basis for a valid growth-factor comparison.
          // After payout: total_payout_value + curator_payout_value = full pool.
          // Before payout (still pending): skip — will be captured on next daily run.
          const hasPaidOut = authorSbd > 0 || curatorSbd > 0 || pendingSbd === 0;
          if (hasPaidOut) {
            const finalTotal = authorSbd + curatorSbd || null;
            update.run(finalTotal, author, permlink);
            // Canonical post-outcome (Phase 1): one row per post, from the same get_content
            // we already fetched — no extra chain call. net_votes/active_votes here are the
            // settled values (richer than the vote-time snapshot in vb_global_vote_outcomes).
            const lastPayout = post.last_payout && !post.last_payout.startsWith("1970")
              ? post.last_payout : null;
            upsertPostOutcome(db, {
              author, permlink,
              postCreatedAt: post.created ?? null,
              finalPayout: finalTotal,
              netVotes: typeof post.net_votes === "number" ? post.net_votes : null,
              activeVotes: Array.isArray(post.active_votes) ? post.active_votes.length : null,
              paidAt: lastPayout,
            });
            finalUpdated++;
          }
        } catch { /* skip — will retry next run */ }

        await sleep(RATE_MS);
      }

      log.info(`${tag} post_final_payout_sbd set for ${finalUpdated} posts`);
    }

    // ── D) Enrich curation estimates for model validation ─────────────────────
    // Runs after realized_curation_sp is cross-updated, so error metrics are
    // immediately computable for any newly realized vote.
    // Runs on every tick including the hourly one: this is what fills
    // estimated_sp_weight for votes cast since the last run. It is already
    // self-limiting (only rows never estimated, or pending with an estimate
    // older than 6h), so the hourly cost is a handful of get_content calls.
    const voters = (db.prepare(
      "SELECT DISTINCT voter FROM vb_global_vote_outcomes ORDER BY voter"
    ).all() as Array<{ voter: string }>).map(r => r.voter);

    for (const voter of voters) {
      try {
        const result = await enrichCurationEstimates(voter, log);
        log.info(`${tag} estimates @${voter}: updated=${result.updated} skipped=${result.skipped}`);
      } catch (err) {
        log.warn({ err }, `${tag} enrichEstimates failed for @${voter}`);
      }
    }

    // ── E) Reconcile canonical post-outcome table (Phase 1, additive) ─────────
    // Folds the latest gvo post-context into vb_post_outcomes (one row per post).
    // Pure SQL, no chain calls; complements the direct writes in section C above.
    try {
      syncPostOutcomesFromGvo(db, log);
    } catch (err) {
      log.warn({ err }, `${tag} post-outcome reconcile failed (non-fatal)`);
    }

    // ── F) Reconcile model-prediction table (Phase 2, additive) ───────────────
    // Folds freshly enriched estimated_sp_* values (section D) into the
    // long-format vb_model_predictions table. Pure SQL, no chain calls.
    try {
      backfillModelPredictions(db, log);
    } catch (err) {
      log.warn({ err }, `${tag} model-prediction reconcile failed (non-fatal)`);
    }

    log.info(`${tag} Done`);
  } finally {
    _running = false;
  }
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

export function msUntilNextFullRun(now: Date = new Date()): number {
  const next = new Date(now);
  next.setUTCHours(RUN_HOUR_UTC, RUN_MINUTE_UTC, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

export function msUntilNextIncrementalRun(now: Date = new Date()): number {
  const next = new Date(now);
  next.setUTCMinutes(INCREMENTAL_MINUTE_UTC, 0, 0);
  if (next <= now) next.setUTCHours(next.getUTCHours() + 1);
  return next.getTime() - now.getTime();
}

export function startPayoutSync(log: typeof console = console): void {
  if (_started) return;
  _started = true;

  const scheduleFull = () => {
    const delay = msUntilNextFullRun();
    _fullTimer = setTimeout(async () => {
      try { await runPayoutSync(log, { mode: "full" }); }
      catch (e) { log.warn({ err: e }, "[PayoutSync] error"); }
      scheduleFull();
    }, delay);
    log.info(`[PayoutSync] Next full run in ${(delay / 3_600_000).toFixed(1)}h`);
  };

  const scheduleIncremental = () => {
    const delay = msUntilNextIncrementalRun();
    _incTimer = setTimeout(async () => {
      try { await runPayoutSync(log, { mode: "incremental" }); }
      catch (e) { log.warn({ err: e }, "[PayoutSync:hourly] error"); }
      scheduleIncremental();
    }, delay);
    log.info(`[PayoutSync:hourly] Next incremental run in ${(delay / 60_000).toFixed(0)}min`);
  };

  // Delay startup run by 120s — after Docker's health check start_period (90s).
  // The SQLite cross-update queries and Steem API calls in runPayoutSync block
  // the Node.js event loop; running them at startup would cause health check
  // failures. chainScan:false keeps this run to the cheap SQL + enrich sections.
  setTimeout(() => {
    runPayoutSync(log, { chainScan: false, mode: "incremental" })
      .catch(e => log.warn({ err: e }, "[PayoutSync] initial run error"));
  }, 120_000);

  scheduleFull();
  scheduleIncremental();
}

export function stopPayoutSync(): void {
  if (_fullTimer) { clearTimeout(_fullTimer); _fullTimer = null; }
  if (_incTimer)  { clearTimeout(_incTimer);  _incTimer  = null; }
  _started = false;
}
