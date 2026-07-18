/**
 * Inflow-Snipe Engine — rule type `inflow_snipe` (Phase 2, shadow-first)
 * ======================================================================
 * Some authors reliably receive a predictable high-value follow-up vote
 * (observed: @realrobinhood's daily post gets @steemchiller's 100 % vote,
 * 20/20 hit rate). Curation return is driven by rshares landing AFTER our
 * vote, so a well-timed early vote in front of that inflow is a value driver
 * that is independent of post quality — pGood must not throttle it
 * (two-term model: w = max(quality term, inflow term); for watchlist authors
 * the inflow term is the configured weight, default 100 %).
 *
 * Timing: fire at max(auction_end + buffer, …) — NEVER inside the reverse
 * auction window. The window is read from live chain config at startup, not
 * hardcoded. Because the observed inflow delay is highly variable (min 8.7
 * min, median 7.3 h), the binding constraint is the MINIMUM: we fire right
 * after the auction (post + ~5:30) and treat anything later than
 * lateLimitSec as missed (skip_too_late).
 *
 * Shadow-first rollout: INFLOW_SNIPE_MODE=shadow logs every would-be snipe to
 * vb_inflow_snipe_events without broadcasting. The weekly refresher fills in
 * whether we would have beaten the inflow vote and — after the 7-day payout
 * window — the counterfactual curation (computeCounterfactual), so simulated
 * vs. actual can be compared for the manual go/no-go before =live.
 *
 * Safety: live mode goes through executeCopilotVotes (pinned path) — same
 * guardrails as every autonomous vote: kill switch, autonomy opt-in, consent,
 * VP floor + 80/83 hysteresis. No bypass. Allowlist is a hard gate on top.
 */

import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";
import { copilotConfig } from "../config.js";
import { createSteemClient } from "../chain/steemBroadcaster.js";
import { executeCopilotVotes } from "./copilotExecutor.js";
import { getVpContext } from "./copilotShadowJob.js";
import {
  computeCounterfactual, voterRsharesPerBps, hypotheticalRshares, type SnapshotVote,
} from "../chain/counterfactualCuration.js";
import { vpCostBps } from "../curation/budgetMath.js";

const PAYOUT_WINDOW_MS = 7 * 24 * 3600 * 1000;

// ── Pure planning helpers (unit-tested) ───────────────────────────────────────

export interface SnipePlan {
  fireAtMs: number;
  action:   "wait" | "fire" | "too_late";
}

/** When to fire on a detected post: right after the reverse auction, never inside it. */
export function planSnipe(p: {
  postCreatedAtMs: number;
  nowMs:           number;
  auctionSec:      number;
  bufferSec:       number;
  lateLimitSec:    number;
}): SnipePlan {
  const fireAtMs = p.postCreatedAtMs + (p.auctionSec + p.bufferSec) * 1_000;
  if (p.nowMs >= p.postCreatedAtMs + p.lateLimitSec * 1_000) return { fireAtMs, action: "too_late" };
  if (p.nowMs >= fireAtMs)                                   return { fireAtMs, action: "fire" };
  return { fireAtMs, action: "wait" };
}

/** Auto-downgrade rule (user decision 2026-07-18): pattern must stay reliable AND sniperable. */
export function assessSnipeability(p: {
  hitRate:          number | null;
  minDelayMin:      number | null;
  minHitRate:       number;
  minDelayFloorMin: number;
}): { snipeable: boolean; reason: string | null } {
  if (p.hitRate == null || p.minDelayMin == null) return { snipeable: false, reason: "no_stats" };
  if (p.hitRate < p.minHitRate) {
    return { snipeable: false, reason: `hit_rate ${(p.hitRate * 100).toFixed(0)}% < ${(p.minHitRate * 100).toFixed(0)}%` };
  }
  if (p.minDelayMin < p.minDelayFloorMin) {
    return { snipeable: false, reason: `inflow vote observed after ${p.minDelayMin.toFixed(1)} min < floor ${p.minDelayFloorMin} min` };
  }
  return { snipeable: true, reason: null };
}

/** Steem timestamps come without timezone suffix — they are UTC. */
export function steemTimeToMs(iso: string): number {
  return new Date(iso.endsWith("Z") ? iso : iso + "Z").getTime();
}

// ── Chain helpers ─────────────────────────────────────────────────────────────

type DbCall = { call(method: string, params: unknown[]): Promise<unknown> };
const dbApi = () => createSteemClient().database as unknown as DbCall;

/**
 * Reverse-auction window from LIVE chain config (spec: never hardcode).
 * Picks the constant matching the running hardfork; falls back to the newest
 * known value only if the RPC fails (logged).
 */
export async function fetchAuctionWindowSec(log: typeof console): Promise<number> {
  try {
    const [cfg, hf] = await Promise.all([
      dbApi().call("get_config", []) as Promise<Record<string, unknown>>,
      dbApi().call("get_hardfork_version", []) as Promise<string>,
    ]);
    const minor = Number(String(hf).split(".")[1] ?? 0);
    const key = minor >= 21 ? "STEEM_REVERSE_AUCTION_WINDOW_SECONDS_HF21"
              : minor >= 20 ? "STEEM_REVERSE_AUCTION_WINDOW_SECONDS_HF20"
              :               "STEEM_REVERSE_AUCTION_WINDOW_SECONDS_HF6";
    const sec = Number(cfg[key]);
    if (Number.isFinite(sec) && sec > 0) {
      log.info(`[InflowSnipe] Reverse auction window from chain (HF ${hf}): ${sec}s`);
      return sec;
    }
    throw new Error(`config key ${key} missing/invalid`);
  } catch (err) {
    log.warn("[InflowSnipe] could not read auction window from chain — falling back to 300s", err);
    return 300;
  }
}

interface ActiveVote { voter: string; percent: number; rshares: string | number; time: string; weight: string | number }

async function fetchActiveVotes(author: string, permlink: string): Promise<ActiveVote[]> {
  return await dbApi().call("get_active_votes", [author, permlink]) as ActiveVote[];
}

// ── Detection & firing ────────────────────────────────────────────────────────

interface WatchRow {
  author: string; enabled: number; weight_bps: number; inflow_voter: string | null;
  snipeable: number; hit_rate: number | null; min_delay_min: number | null; refreshed_at: string | null;
}

interface EventRow {
  id: string; username: string; author: string; permlink: string;
  post_created_at: string; scheduled_for: string; mode: string; weight_bps: number; status: string;
  fired_at: string | null; inflow_vote_at: string | null; cf_curation_sp: number | null;
}

function detectNewPosts(auctionSec: number, log: typeof console): void {
  const db  = getDb();
  const cfg = copilotConfig.snipe;
  const now = Date.now();
  const watch = db.prepare(
    "SELECT * FROM vb_inflow_snipe_authors WHERE enabled = 1 AND snipeable = 1"
  ).all() as WatchRow[];

  for (const w of watch) {
    // PostScanner refreshes vb_posts every ~90s for strategy authors — the
    // exact `created` second lives there, no extra RPC needed for detection.
    const post = db.prepare(`
      SELECT permlink, created FROM vb_posts
      WHERE author = ? ORDER BY created DESC LIMIT 1
    `).get(w.author) as { permlink: string; created: string } | undefined;
    if (!post) continue;

    const createdMs = steemTimeToMs(post.created);
    // Ignore anything older than the late limit + 1h — history, not a miss.
    if (now - createdMs > (cfg.lateLimitSec + 3_600) * 1_000) continue;

    for (const voter of cfg.allowlist) {
      const exists = db.prepare(
        "SELECT 1 FROM vb_inflow_snipe_events WHERE username = ? AND author = ? AND permlink = ?"
      ).get(voter, w.author, post.permlink);
      if (exists) continue;

      const plan = planSnipe({
        postCreatedAtMs: createdMs, nowMs: now,
        auctionSec, bufferSec: cfg.auctionBufferSec, lateLimitSec: cfg.lateLimitSec,
      });
      const status = plan.action === "too_late" ? "skip_too_late" : "scheduled";
      db.prepare(`
        INSERT INTO vb_inflow_snipe_events
          (id, username, author, permlink, post_created_at, detected_at, scheduled_for, mode, weight_bps, status, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(), voter, w.author, post.permlink,
        new Date(createdMs).toISOString(), new Date(now).toISOString(),
        new Date(plan.fireAtMs).toISOString(), cfg.mode, w.weight_bps, status,
        status === "skip_too_late" ? `detected ${((now - createdMs) / 60_000).toFixed(1)} min after post` : null,
      );
      log.info(
        `[InflowSnipe] ${voter}: @${w.author}/${post.permlink} detected ` +
        `(${((now - createdMs) / 1_000).toFixed(0)}s old) → ${status}` +
        (status === "scheduled" ? ` for ${new Date(plan.fireAtMs).toISOString()}` : "")
      );
    }
  }
}

async function fireDueEvents(log: typeof console): Promise<void> {
  const db  = getDb();
  const cfg = copilotConfig.snipe;
  const due = db.prepare(
    "SELECT * FROM vb_inflow_snipe_events WHERE status = 'scheduled' AND scheduled_for <= ?"
  ).all(new Date().toISOString()) as EventRow[];

  for (const e of due) {
    const set = (status: string, detail: string | null, shadowRowId?: string) => db.prepare(
      "UPDATE vb_inflow_snipe_events SET status = ?, detail = ?, fired_at = ?, shadow_row_id = ? WHERE id = ?"
    ).run(status, detail, new Date().toISOString(), shadowRowId ?? null, e.id);

    // Final late guard (e.g. after a restart that slept through the window).
    if (Date.now() > steemTimeToMs(e.post_created_at) + cfg.lateLimitSec * 1_000) {
      set("skip_too_late", "fire window missed (restart/downtime?)");
      continue;
    }
    // Dedup: the pinned immer_voten rule (or a manual vote) may have gotten there first.
    const voted = db.prepare(`
      SELECT 1 FROM audit_events
      WHERE username = ? AND author = ? AND permlink = ? AND type = 'vote_broadcast_success'
    `).get(e.username, e.author, e.permlink);
    if (voted) { set("skip_already_voted", "already voted (other rule/manual)"); continue; }

    if (cfg.mode === "shadow") {
      set("shadow_logged", `shadow: would broadcast ${e.weight_bps} bps now`);
      log.info(`[InflowSnipe] SHADOW ${e.username}: would vote @${e.author}/${e.permlink} weight=${e.weight_bps} now`);
      continue;
    }

    // ── LIVE: full-fidelity decision row + the regular executor (pinned path) ──
    const vpCtx = getVpContext(e.username);
    if (!vpCtx) { set("blocked", "no VP snapshot"); continue; }
    const runId = randomUUID();
    const rowId = randomUUID();
    db.prepare(`
      INSERT INTO vb_copilot_shadow_runs
        (id, run_id, username, run_at, decision, author, permlink, category,
         suggested_weight_bps, vp_cost_bps, vp_bps_at_run, vp_budget_bps, reasons_json, signals_json)
      VALUES (?, ?, ?, ?, 'would_vote', ?, ?, 'inflow_snipe', ?, ?, ?, ?, ?, ?)
    `).run(
      rowId, runId, e.username, new Date().toISOString(), e.author, e.permlink,
      e.weight_bps, vpCostBps(e.weight_bps), vpCtx.vpBps, vpCtx.budgetBps,
      JSON.stringify([
        "Regel: inflow_snipe — vorhersehbarer Folge-Vote, Timing schlägt Qualität",
        `Snipe-Fenster: Post + Auction + ${cfg.auctionBufferSec}s`,
      ]),
      JSON.stringify({ rule: "inflow_snipe", scheduled_for: e.scheduled_for, post_created_at: e.post_created_at }),
    );
    try {
      const summary = await executeCopilotVotes({
        username: e.username, runId,
        vpBps: vpCtx.vpBps, fullPowerVoteUsd: vpCtx.voteUsd,
        candidates: [{
          rowId, author: e.author, permlink: e.permlink,
          weightBps: e.weight_bps, category: "inflow_snipe",
          pinned: true, v4PGood: null, v4Threshold: null, ruleType: "inflow_snipe",
        }],
        log,
      });
      const row = db.prepare("SELECT executed_tx_id, executed_error FROM vb_copilot_shadow_runs WHERE id = ?")
        .get(rowId) as { executed_tx_id: string | null; executed_error: string | null } | undefined;
      if (summary.broadcast === 1) set("broadcast", `tx=${row?.executed_tx_id}`, rowId);
      else                         set("blocked", row?.executed_error ?? "blocked (see audit)", rowId);
    } catch (err) {
      set("failed", String(err).slice(0, 300), rowId);
      log.warn(`[InflowSnipe] ${e.username}: executor error on @${e.author}/${e.permlink}`, err);
    }
  }
}

// ── Weekly stats refresh + event resolution ───────────────────────────────────

export async function refreshSnipeAuthor(w: WatchRow, log: typeof console): Promise<void> {
  const db  = getDb();
  const cfg = copilotConfig.snipe;
  const inflowVoter = w.inflow_voter;
  if (!inflowVoter) return;

  const posts = (await dbApi().call("get_discussions_by_author_before_date",
    [w.author, "", new Date().toISOString().slice(0, 19), 21]) as Array<{
      author: string; permlink: string; created: string; parent_author: string;
    }>).filter(p => p.author === w.author && p.parent_author === "").slice(0, 20);
  if (posts.length === 0) return;

  const delays: number[] = [];
  const weights: number[] = [];
  const shares: number[] = [];
  const votesByPermlink = new Map<string, ActiveVote[]>();
  for (const p of posts) {
    const votes = await fetchActiveVotes(w.author, p.permlink);
    votesByPermlink.set(p.permlink, votes);
    const iv = votes.find(v => v.voter === inflowVoter);
    if (!iv) continue;
    delays.push((steemTimeToMs(iv.time) - steemTimeToMs(p.created)) / 60_000);
    weights.push(iv.percent / 100);
    const total = votes.reduce((s, v) => s + Number(v.rshares), 0);
    if (total > 0) shares.push(Number(iv.rshares) / total);
  }

  const hitRate  = delays.length / posts.length;
  const minDelay = delays.length ? Math.min(...delays) : null;
  const median   = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const verdict  = assessSnipeability({
    hitRate, minDelayMin: minDelay,
    minHitRate: cfg.minHitRate, minDelayFloorMin: cfg.minDelayFloorMin,
  });
  db.prepare(`
    UPDATE vb_inflow_snipe_authors
    SET snipeable = ?, hit_rate = ?, min_delay_min = ?, median_delay_min = ?,
        inflow_weight_pct = ?, expected_inflow_share = ?, posts_analyzed = ?, refreshed_at = ?,
        note = COALESCE(?, note)
    WHERE author = ?
  `).run(
    verdict.snipeable ? 1 : 0, hitRate, minDelay, median(delays),
    median(weights), median(shares), posts.length, new Date().toISOString(),
    verdict.reason ? `DOWNGRADE ${new Date().toISOString().slice(0, 10)}: ${verdict.reason}` : null,
    w.author,
  );
  if (!verdict.snipeable && w.snipeable === 1) {
    log.warn(`[InflowSnipe] @${w.author} downgraded to NOT snipeable — ${verdict.reason}`);
  } else {
    log.info(`[InflowSnipe] @${w.author} stats refreshed: hitRate=${(hitRate * 100).toFixed(0)}% minDelay=${minDelay?.toFixed(1)}min posts=${posts.length}`);
  }

  // Resolve open events: did we (or would we have) beat the inflow vote?
  const open = db.prepare(`
    SELECT * FROM vb_inflow_snipe_events
    WHERE author = ? AND inflow_vote_at IS NULL AND status IN ('shadow_logged', 'broadcast')
  `).all(w.author) as EventRow[];
  for (const e of open) {
    const votes = votesByPermlink.get(e.permlink) ?? await fetchActiveVotes(w.author, e.permlink);
    const iv = votes.find(v => v.voter === inflowVoter);
    if (!iv) continue;
    const ivMs = steemTimeToMs(iv.time);
    const ourMs = new Date(e.fired_at ?? e.scheduled_for).getTime();
    db.prepare(`
      UPDATE vb_inflow_snipe_events
      SET inflow_vote_at = ?, inflow_delay_min = ?, beat_inflow = ? WHERE id = ?
    `).run(new Date(ivMs).toISOString(),
      (ivMs - steemTimeToMs(e.post_created_at)) / 60_000, ourMs < ivMs ? 1 : 0, e.id);
  }

  // Payout-cycle validation for shadow events: counterfactual curation of the
  // would-be snipe once the post has settled (basis for the go/no-go report).
  const settled = db.prepare(`
    SELECT * FROM vb_inflow_snipe_events
    WHERE author = ? AND status = 'shadow_logged' AND cf_curation_sp IS NULL
      AND post_created_at <= ?
  `).all(w.author, new Date(Date.now() - PAYOUT_WINDOW_MS).toISOString()) as EventRow[];
  for (const e of settled) {
    try {
      const content = await dbApi().call("get_content", [e.author, e.permlink]) as {
        created: string; total_payout_value?: string; curator_payout_value?: string;
      };
      const payoutSbd = parseFloat(content.total_payout_value ?? "0") + parseFloat(content.curator_payout_value ?? "0");
      const votes = (await fetchActiveVotes(e.author, e.permlink)).map((v): SnapshotVote => ({
        v: v.voter, r: Number(v.rshares), w: Number(v.weight), p: v.percent, t: v.time,
      }));
      const rUnit = voterRsharesPerBps(db, e.username);
      if (rUnit == null) continue;
      const price = db.prepare("SELECT steem_usd, sbd_usd FROM vb_price_history ORDER BY sampled_at DESC LIMIT 1")
        .get() as { steem_usd: number; sbd_usd: number } | undefined;
      const sbdPerSteem = price && price.steem_usd > 0 ? price.sbd_usd / price.steem_usd : 0;
      const cf = computeCounterfactual({
        votes, postCreatedAt: content.created, finalPayoutSbd: payoutSbd,
        myRshares: hypotheticalRshares(rUnit, e.weight_bps, null),
        myVoteTimeIso: new Date(e.fired_at ?? e.scheduled_for).toISOString(),
        sbdPerSteem,
      });
      if (cf) {
        db.prepare("UPDATE vb_inflow_snipe_events SET cf_curation_sp = ?, cf_computed_at = ? WHERE id = ?")
          .run(cf.curationSp, new Date().toISOString(), e.id);
        log.info(`[InflowSnipe] shadow cf: @${e.author}/${e.permlink} → ${cf.curationSp} SP (${e.weight_bps} bps at snipe time)`);
      }
    } catch (err) {
      log.warn(`[InflowSnipe] cf failed for @${e.author}/${e.permlink}`, err);
    }
  }
}

async function refreshStaleAuthors(log: typeof console): Promise<void> {
  const cfg = copilotConfig.snipe;
  const stale = getDb().prepare(`
    SELECT * FROM vb_inflow_snipe_authors
    WHERE enabled = 1 AND (refreshed_at IS NULL OR refreshed_at <= ?)
  `).all(new Date(Date.now() - cfg.refreshDays * 24 * 3600 * 1000).toISOString()) as WatchRow[];
  for (const w of stale) {
    try { await refreshSnipeAuthor(w, log); }
    catch (err) { log.warn(`[InflowSnipe] refresh failed for @${w.author}`, err); }
  }
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

let _started = false;
let _timer: ReturnType<typeof setTimeout> | null = null;
let _auctionSec = 300;

export function startInflowSnipe(log: typeof console = console): void {
  if (_started) return;
  _started = true;
  const cfg = copilotConfig.snipe;

  void (async () => {
    _auctionSec = await fetchAuctionWindowSec(log);
    log.info(
      `[InflowSnipe] Started — mode=${cfg.mode}, allowlist=[${cfg.allowlist.join(", ")}], ` +
      `fire at post + ${_auctionSec + cfg.auctionBufferSec}s, late limit ${cfg.lateLimitSec}s, tick ${cfg.pollSec}s`
    );
    // Stats refresh once at startup (if stale), then piggybacked on the tick daily.
    await refreshStaleAuthors(log);

    let lastRefreshCheck = Date.now();
    const tick = async (): Promise<void> => {
      try {
        detectNewPosts(_auctionSec, log);
        await fireDueEvents(log);
        if (Date.now() - lastRefreshCheck > 24 * 3600 * 1000) {
          lastRefreshCheck = Date.now();
          await refreshStaleAuthors(log);
        }
      } catch (err) {
        log.warn("[InflowSnipe] tick error:", err);
      }
      _timer = setTimeout(() => { void tick(); }, cfg.pollSec * 1_000);
    };
    void tick();
  })();
}

export function stopInflowSnipe(): void {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _started = false;
}
