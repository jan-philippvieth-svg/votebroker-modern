/**
 * Shadow Outcome Resolver Job
 *
 * Runs daily at 06:00 UTC. For each shadow-run row (would_vote / skip_score /
 * skip_budget) where the 7-day payout window has closed, fetches the final
 * post state via get_content and writes back the resolved payout, vote counts,
 * and an outcome_status so the confusion matrix can be computed.
 *
 * outcome_status values:
 *   unresolved       — not yet processed (default)
 *   resolved         — get_content succeeded and payout is written
 *   content_missing  — post returned no author (deleted / not found)
 *   error            — network / timeout error — will retry on next run
 */

import { createSteemClient } from "../chain/steemBroadcaster.js";
import { fetchLiveSbdPerSteem } from "../chain/steemAccount.js";
import {
  computeCounterfactual, voterRsharesPerBps, hypotheticalRshares,
  type SnapshotVote,
} from "../chain/counterfactualCuration.js";
import { getDb } from "../db/index.js";
import { runV5Training } from "./v5Training.js";

const RUN_HOUR_UTC   = 6;
const RUN_MINUTE_UTC = 0;
const RATE_MS        = 150;
const BATCH_LIMIT    = 300;
// Require 7 days + 12 hours to be safely past payout. Exported so the admin
// research timeline can compute resolution ETAs against the exact same window.
export const RESOLUTION_WINDOW_HOURS = 7 * 24 + 12;
const MIN_AGE_HOURS  = RESOLUTION_WINDOW_HOURS;

let _timer:   ReturnType<typeof setTimeout> | null = null;
let _running  = false;
let _started  = false;

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

// ── Core resolver ─────────────────────────────────────────────────────────────

export async function runShadowOutcomeResolver(log: typeof console = console): Promise<void> {
  if (_running) { log.info("[ShadowResolver] Already running, skipping"); return; }
  _running = true;

  try {
    const db     = getDb();
    const client = createSteemClient();

    // Fetch unresolved rows that are old enough (7.5 days), limit one per unique post
    const unresolved = db.prepare(`
      SELECT DISTINCT author, permlink
      FROM vb_copilot_shadow_runs
      WHERE outcome_status = 'unresolved'
        AND decision IN ('would_vote', 'skip_score', 'skip_budget')
        AND author IS NOT NULL
        AND permlink IS NOT NULL
        AND run_at < datetime('now', '-${MIN_AGE_HOURS} hours')
      ORDER BY run_at ASC
      LIMIT ${BATCH_LIMIT}
    `).all() as Array<{ author: string; permlink: string }>;

    log.info(`[ShadowResolver] ${unresolved.length} unique posts to resolve`);
    if (unresolved.length === 0) return;

    const updateResolved = db.prepare(`
      UPDATE vb_copilot_shadow_runs
      SET outcome_status              = 'resolved',
          resolved_payout_sbd        = @payout,
          resolved_vote_count        = @voteCount,
          resolved_active_votes_count = @activeVoteCount,
          resolved_at                = @resolvedAt
      WHERE author = @author AND permlink = @permlink
        AND outcome_status = 'unresolved'
    `);

    // ── Phase 1 (v5): counterfactual label infrastructure ─────────────────────
    const insertSnapshot = db.prepare(`
      INSERT OR REPLACE INTO vb_post_vote_snapshots
        (author, permlink, post_created_at, final_payout_sbd, vote_count, votes_json, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `);
    const updateCf = db.prepare(`
      UPDATE vb_copilot_shadow_runs
      SET cf_curation_sp = ?, cf_share = ?, cf_method = ?, cf_computed_at = datetime('now')
      WHERE id = ?
    `);
    // Candidate rows the counterfactual applies to (per row: own weight/VP/time).
    const selectCfRows = db.prepare(`
      SELECT id, username, suggested_weight_bps, vp_bps_at_run, run_at
      FROM vb_copilot_shadow_runs
      WHERE author = ? AND permlink = ?
        AND decision IN ('would_vote', 'skip_score', 'skip_budget')
        AND cf_curation_sp IS NULL
        AND suggested_weight_bps IS NOT NULL
    `);
    // Voter rshares calibration — cached per run (one voter in practice).
    const rUnitCache = new Map<string, number | null>();
    const rUnitFor = (voter: string): number | null => {
      if (!rUnitCache.has(voter)) rUnitCache.set(voter, voterRsharesPerBps(db, voter));
      return rUnitCache.get(voter) ?? null;
    };
    let sbdPerSteem = 0;
    try { sbdPerSteem = await fetchLiveSbdPerSteem(); } catch { /* cf labels skipped this run */ }

    const updateMissing = db.prepare(`
      UPDATE vb_copilot_shadow_runs
      SET outcome_status = 'content_missing', resolved_at = @resolvedAt
      WHERE author = @author AND permlink = @permlink
        AND outcome_status = 'unresolved'
    `);

    const updateError = db.prepare(`
      UPDATE vb_copilot_shadow_runs
      SET outcome_status = 'error', resolved_at = @resolvedAt
      WHERE author = @author AND permlink = @permlink
        AND outcome_status = 'unresolved'
    `);

    let resolved = 0, missing = 0, errors = 0, cfLabeled = 0;

    for (const { author, permlink } of unresolved) {
      const resolvedAt = new Date().toISOString();

      try {
        const post = await Promise.race([
          client.database.call("get_content", [author, permlink]),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 8_000)),
        ]) as {
          author?:               string;
          created?:              string;
          total_payout_value?:   string;   // non-zero after settlement
          curator_payout_value?: string;
          pending_payout_value?: string;
          net_votes?:            number;
          active_votes?:         Array<{
            voter: string; rshares: string | number; weight: string | number;
            percent: string | number; time: string;
          }>;
        };

        if (!post?.author) {
          updateMissing.run({ author, permlink, resolvedAt });
          missing++;
        } else {
          const authorSbd  = parseFloat(String(post.total_payout_value   ?? "0").split(" ")[0]) || 0;
          const curatorSbd = parseFloat(String(post.curator_payout_value ?? "0").split(" ")[0]) || 0;
          const pendingSbd = parseFloat(String(post.pending_payout_value ?? "0").split(" ")[0]) || 0;

          // After payout: author + curator = full pool; pending = 0
          // If still pending (edge case): use pending as best estimate
          const payout = (authorSbd + curatorSbd) > 0
            ? authorSbd + curatorSbd
            : pendingSbd;

          updateResolved.run({
            author,
            permlink,
            payout,
            voteCount:       post.net_votes ?? null,
            activeVoteCount: post.active_votes?.length ?? null,
            resolvedAt,
          });
          resolved++;

          // ── Counterfactual labels (Phase 1, v5) — pure local computation ────
          // Persist the settled vote list, then label every candidate row on this
          // post (would_vote AND skips) with the curation SP OUR hypothetical vote
          // would have realized. Non-fatal: a cf failure never blocks resolution.
          try {
            const snapVotes: SnapshotVote[] = (post.active_votes ?? []).map(v => ({
              v: v.voter,
              r: Number(v.rshares) || 0,
              w: Number(v.weight)  || 0,
              p: Number(v.percent) || 0,
              t: v.time,
            }));
            if (snapVotes.length > 0 && post.created) {
              insertSnapshot.run(
                author, permlink, post.created, payout,
                snapVotes.length, JSON.stringify(snapVotes),
              );
            }
            // payout <= 0 still labels (cf = 0, real negative) — handled in computeCounterfactual.
            if (post.created && sbdPerSteem > 0) {
              const cfRows = selectCfRows.all(author, permlink) as Array<{
                id: string; username: string;
                suggested_weight_bps: number; vp_bps_at_run: number | null; run_at: string;
              }>;
              for (const row of cfRows) {
                const rUnit = rUnitFor(row.username);
                if (rUnit == null) continue;   // voter not calibratable yet (<3 real votes)
                const cf = computeCounterfactual({
                  votes:          snapVotes,
                  postCreatedAt:  post.created,
                  finalPayoutSbd: payout,
                  myRshares:      hypotheticalRshares(rUnit, row.suggested_weight_bps, row.vp_bps_at_run),
                  myVoteTimeIso:  row.run_at,
                  sbdPerSteem,
                });
                if (cf) { updateCf.run(cf.curationSp, cf.share, cf.method, row.id); cfLabeled++; }
              }
            }
          } catch (cfErr) {
            log.warn(`[ShadowResolver] cf-label failed for @${author}/${permlink}:`, cfErr);
          }
        }
      } catch {
        updateError.run({ author, permlink, resolvedAt });
        errors++;
      }

      await sleep(RATE_MS);
    }

    log.info(
      `[ShadowResolver] Done — resolved=${resolved} missing=${missing} errors=${errors} ` +
      `cfLabeled=${cfLabeled} (errors will retry next daily run)`
    );

    // Refit the v5 calibration on the grown label set (pure SQL + math, non-fatal).
    try { runV5Training(log); } catch (err) { log.warn("[ShadowResolver] v5 refit failed:", err); }
  } finally {
    _running = false;
  }
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

function msUntilNextRun(): number {
  const now  = new Date();
  const next = new Date(now);
  next.setUTCHours(RUN_HOUR_UTC, RUN_MINUTE_UTC, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

export function startShadowOutcomeResolver(log: typeof console = console): void {
  if (_started) return;
  _started = true;

  function schedule(): void {
    const delay = msUntilNextRun();
    log.info(`[ShadowResolver] Next run in ${Math.round(delay / 60_000)} min (${RUN_HOUR_UTC}:${String(RUN_MINUTE_UTC).padStart(2,"0")} UTC)`);
    _timer = setTimeout(async () => {
      try { await runShadowOutcomeResolver(log); } catch (err) { log.warn("[ShadowResolver] run error:", err); }
      schedule();
    }, delay);
  }

  // Run once on startup (background, delayed — the resolver is cheap but we
  // don't want it competing with payoutSync's 04:00 chain scan)
  setTimeout(() => {
    runShadowOutcomeResolver(log).catch(err => log.warn("[ShadowResolver] startup run error:", err));
    schedule();
  }, 15_000);

  log.info("[ShadowResolver] Started — resolves shadow outcomes daily at 06:00 UTC");
}

export function stopShadowOutcomeResolver(): void {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _started = false;
}
