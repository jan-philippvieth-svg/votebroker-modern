/**
 * CoPilot Shadow Job — Dry-Run Vote Intelligence
 *
 * Runs every 30 minutes. For each user who has granted `auto_vote` consent
 * and has a strategy configured, this job evaluates which posts the CoPilot
 * *would* vote and why — but sends no broadcasts.
 *
 * Each decision is written to `vb_copilot_shadow_runs` with full signal context
 * so decisions can be reviewed manually before autonomous execution is ever enabled.
 *
 * Scoring gate: candidates below the per-category minimum postScore are rejected.
 * This prevents spending VP on stale posts when a fresher post may appear soon.
 *
 * Decision model: which model gates the operative `decision` is configured via
 * COPILOT_DECISION_MODEL (config.ts, default v4 — ADR-008). Candidate selection
 * (which post of an author) stays v3's ranking: the matched-cohort evidence
 * validates v4's verdicts on exactly these logged candidates, not v4's own
 * picks. All models keep recording their own verdicts in vb_model_predictions.
 * v4 and v5 additionally rank the whole eligible set and record their own top
 * pick (independentBest) — analysis only, it never moves the logged candidate.
 */

import { randomUUID } from "node:crypto";
import { getDb } from "../db/index.js";
import { hasConsent } from "../consent/consentStore.js";
import { loadStrategy } from "../strategy/strategyStore.js";
import { fetchRecentPostsWithVotes, type PostOpportunity } from "../chain/recentPosts.js";
import { calcOpportunityScore, OPPORTUNITY_GATE } from "../chain/opportunityScore.js";
import { calcOpportunityScoreV4, V4_VERSION, type V4Result, type V4Params } from "../chain/opportunityScoreV4.js";
import { calcOpportunityScoreV5, getActiveV5Calibration, type V5Result } from "../chain/opportunityScoreV5.js";
import { MIN_GROWTH_FACTOR_SAMPLE } from "./signalCompute.js";
import { getPostCacheMetrics } from "../chain/postCache.js";
import { vpCostBps, dynamicBudgetPct } from "../curation/budgetMath.js";
import { buildAuthorYieldModel, type AuthorYieldStats } from "../curation/authorYield.js";
import { upsertModelPrediction } from "../chain/modelPredictions.js";
import { copilotConfig } from "../config.js";
import { executeCopilotVotes } from "./copilotExecutor.js";

// ── Types ─────────────────────────────────────────────────────────────────────

type StrategyCategory = "immer_voten" | "lieblingsautor" | "bevorzugt" | "normal" | "niedrig" | "ignorieren";

interface StrategyRule {
  username:         string;
  category:         StrategyCategory;
  maxWeightPct:     number;
  minWeightPct:     number;
  enabled:          boolean;
  selectionReasons: string[];
}

type ShadowDecision = "would_vote" | "skip_score" | "skip_no_posts" | "skip_already_voted" | "skip_budget";

interface ShadowRow {
  id:                   string;
  run_id:               string;
  username:             string;
  run_at:               string;
  decision:             ShadowDecision;
  author:               string | null;
  permlink:             string | null;
  title:                string | null;
  category:             string | null;
  post_score:           number | null;
  score_gate:           number | null;
  suggested_weight_bps: number | null;
  vp_cost_bps:          number | null;
  expected_vote_usd:    number | null;
  reasons_json:         string | null;
  skip_reason:          string | null;
  vp_bps_at_run:        number;
  vp_budget_bps:        number;
  signals_json:         string | null;
  // Shadow model v4 — side-by-side verdict on the same candidate. Optional here:
  // candidate-bearing rows set them via v4Fields(); the rest default to null at insert.
  v4_score?:                 number | null;
  v4_decision?:              string | null;
  v4_components?:            string | null;
  v4_version?:               string | null;
  author_prior_used?:        number | null;
  author_history_available?: number | null;
}

// VP cost (vp_cost_bps = weight_bps / 50) is shared with the planner — see
// curation/budgetMath.ts. Steem regenerates 20 pp of VP per day.
const DAILY_REGEN_BPS = 2_000;

// ── VP helpers ────────────────────────────────────────────────────────────────

interface VpContext {
  vpBps:       number;   // current VP (0–10 000)
  budgetBps:   number;   // VP available to spend today while keeping tomorrow at target
  voteUsd:     number;   // value of a 100% vote in USD
}

export function getVpContext(username: string): VpContext | null {
  const db = getDb();

  // Latest sampled VP snapshot
  const snap = db.prepare(`
    SELECT vp_bps, sp_approx, full_vote_usd FROM vb_vp_snapshots
    WHERE username = ? ORDER BY sampled_at DESC LIMIT 1
  `).get(username) as { vp_bps: number; sp_approx: number; full_vote_usd: number | null } | undefined;

  if (!snap) return null;

  const vpBps      = snap.vp_bps;
  const vpPct      = vpBps / 100;
  const targetPct  = 80;                              // floor: keep tomorrow at 80%
  const budgetPct   = dynamicBudgetPct(vpPct, targetPct, DAILY_REGEN_BPS / 100);
  const budgetBps   = Math.round(budgetPct * 100);

  // Full-power vote value in USD, VP-scaled. full_vote_usd is the sampler's
  // reward-fund-based estimate at 100% VP; scale to current VP (rshares ∝ mana).
  // Fallback for pre-2026-07-26 snapshot rows (full_vote_usd NULL): the legacy
  // proxy — knowingly wrong in scale (sp_approx held VESTS there), kept only so
  // the first run after deploy is not blocked before the sampler's next tick.
  const voteUsd = snap.full_vote_usd !== null
    ? Math.round(snap.full_vote_usd * (vpPct / 100) * 10_000) / 10_000
    : Math.round(snap.sp_approx * 0.02 * (vpPct / 100) * 10_000) / 10_000;

  return { vpBps, budgetBps, voteUsd };
}

// ── Recently voted buffer (audit_events catches lag before chain sync) ────────

function getRecentlyVotedKeys(voter: string): Set<string> {
  const since = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
  const rows = getDb().prepare(`
    SELECT author, permlink FROM audit_events
    WHERE username = ? AND type IN ('vote_broadcast_success', 'vote_broadcast_attempt')
      AND author IS NOT NULL AND created_at >= ?
  `).all(voter, since) as Array<{ author: string; permlink: string }>;
  return new Set(rows.map(r => `${r.author}/${r.permlink}`));
}

// ── Whale signal lookup (optional enrichment) ─────────────────────────────────

interface WhaleSignal {
  whaleCount:       number;
  avgPayoutSbd:     number;
  avgGrowthFactor:  number | null;
  // Extra fields v4 consumes (v3 ignores these) — quality priors, whale-robust.
  medianPayoutSbd:  number | null;
  whaleFollowRate:  number | null;
  spPerVpCv:        number | null;
}

function getWhaleSignal(author: string): WhaleSignal | null {
  const row = getDb().prepare(`
    SELECT whale_count, avg_payout_sbd, median_payout_sbd, whale_follow_rate,
           sp_per_vp_cv, avg_growth_factor, gf_sample_n
    FROM vb_signal_author WHERE author = ?
  `).get(author) as {
    whale_count: number; avg_payout_sbd: number; median_payout_sbd: number | null;
    whale_follow_rate: number | null; sp_per_vp_cv: number | null;
    avg_growth_factor: number | null; gf_sample_n: number | null;
  } | undefined;
  if (!row) return null;
  // Only expose growth factor when sample is large enough to be reliable
  const reliableGf = (row.gf_sample_n ?? 0) >= MIN_GROWTH_FACTOR_SAMPLE ? row.avg_growth_factor : null;
  return {
    whaleCount:      row.whale_count ?? 0,
    avgPayoutSbd:    row.avg_payout_sbd ?? 0,
    avgGrowthFactor: reliableGf,
    medianPayoutSbd: row.median_payout_sbd,
    whaleFollowRate: row.whale_follow_rate,
    spPerVpCv:       row.sp_per_vp_cv,
  };
}

// ── Community signal lookup (vb_signal_community) — weak prior for v4 ──────────

function getCommunityAvgPayout(community: string | null): number | undefined {
  if (!community) return undefined;
  const row = getDb().prepare(
    `SELECT avg_payout_sbd FROM vb_signal_community WHERE community = ?`
  ).get(community) as { avg_payout_sbd: number | null } | undefined;
  return row?.avg_payout_sbd ?? undefined;
}

// ── v4 shadow model glue ──────────────────────────────────────────────────────
// v4 is scored on the SAME candidate v3 logs (true per-candidate side-by-side).
// It never broadcasts; these fields land in the existing shadow row next to v3's.

interface V4RowFields {
  v4_score:                 number | null;
  v4_decision:              string | null;
  v4_components:            string | null;
  v4_version:               string | null;
  author_prior_used:        number | null;   // unknownAuthorPrior applied (null = real history used)
  author_history_available: number | null;   // 1 = author history present, 0 = prior used, null = no candidate
}

const V4_NULL: V4RowFields = {
  v4_score: null, v4_decision: null, v4_components: null, v4_version: null,
  author_prior_used: null, author_history_available: null,
};

function buildV4Params(category: string, post: PostOpportunity, whale: WhaleSignal | null): V4Params {
  return {
    ageMinutes:            post.ageMinutes,
    remainingHours:        post.remainingHours,
    pendingPayoutSbd:      post.pendingPayoutSbd,
    activeVotesCount:      post.activeVotesCount,
    isSelfPost:            post.isSelfPost,
    category,
    authorMedianPayoutSbd: whale?.medianPayoutSbd ?? undefined,
    authorAvgPayoutSbd:    whale?.avgPayoutSbd ?? undefined,
    whaleCount:            whale?.whaleCount ?? undefined,
    whaleFollowRate:       whale?.whaleFollowRate ?? undefined,
    spPerVpCv:             whale?.spPerVpCv ?? undefined,
    communityAvgPayoutSbd: getCommunityAvgPayout(post.community),
  };
}

// Map a V4Result (+ optional independent-pick divergence note) to row columns.
// v5's logged verdict plus its own top pick over the candidate set. Mirrors the
// independentBest that v4 carries in v4_components: the verdict belongs to the
// candidate the row logged (that is the one the resolver labels), the pick makes
// a divergent choice visible without changing what gets labeled.
export interface V5Logged {
  result:          V5Result;
  independentBest: { permlink: string; evSpPerVp: number; score: number; diverges: boolean };
}

/**
 * Rank v5-scored candidates and build the row's v5 payload.
 *
 * The verdict returned is the one for `loggedPermlink` — the candidate v3 picked
 * and the resolver will label — NEVER the top pick's. Ranking only fills
 * independentBest. Returns null when v5 did not score the logged candidate
 * (unknown voter scale, hard skip filtered upstream); the row then carries no v5
 * prediction at all, which keeps the arena's cohorts honest.
 */
export function pickV5Logged(
  scored: Array<{ permlink: string; v5: V5Result }>,
  loggedPermlink: string,
): V5Logged | null {
  const onLogged = scored.find(s => s.permlink === loggedPermlink);
  if (!onLogged) return null;

  const top = scored.reduce((a, b) => (b.v5.evSpPerVp > a.v5.evSpPerVp ? b : a));
  return {
    result: onLogged.v5,
    independentBest: {
      permlink:  top.permlink,
      evSpPerVp: top.v5.evSpPerVp,
      score:     top.v5.score,
      diverges:  top.permlink !== loggedPermlink,
    },
  };
}

function v4Fields(
  v4: V4Result,
  independentBest?: { permlink: string; score: number; diverges: boolean },
): V4RowFields {
  const decision = v4.hardSkip != null ? "skip_hard" : v4.wouldAct ? "would_vote" : "skip_score";
  return {
    v4_score:                 v4.score,
    v4_decision:              decision,
    v4_components:            JSON.stringify({ ...v4.components, pGood: v4.pGood, threshold: v4.threshold, hardSkip: v4.hardSkip, independentBest }),
    v4_version:               V4_VERSION,
    author_prior_used:        v4.authorPriorUsed,
    author_history_available: v4.authorHistoryAvailable ? 1 : 0,
  };
}

// ── Author history lookup (sp_per_vp from realized votes) ─────────────────────

function getAuthorAvgSpPerVp(voter: string, author: string): number | undefined {
  const row = getDb().prepare(`
    SELECT AVG(realized_curation_sp / (weight_bps / 10000.0)) as avg_sp_per_vp,
           COUNT(*) as n
    FROM vb_global_vote_outcomes
    WHERE voter = ? AND author = ? AND realized_curation_sp IS NOT NULL AND weight_bps > 0
  `).get(voter, author) as { avg_sp_per_vp: number | null; n: number } | undefined;
  if (!row || row.n < 3 || row.avg_sp_per_vp === null) return undefined; // need ≥3 data points
  return row.avg_sp_per_vp;
}

// ── Author shadow precision (fraction of resolved would_vote that paid ≥1 SBD) ──
// Minimum 5 resolved votes required for reliability. Used as Gate-3 exception:
// authors with proven shadow quality bypass the "niedrig + no whale" skip.

function getAuthorShadowPrecision(
  username: string,
  author: string,
): { precision: number; n: number } | null {
  const row = getDb().prepare(`
    SELECT COUNT(*) as n,
           SUM(CASE WHEN resolved_payout_sbd >= 1.0 THEN 1.0 ELSE 0.0 END) as tp_count
    FROM vb_copilot_shadow_runs
    WHERE username = ? AND author = ?
      AND decision = 'would_vote'
      AND outcome_status = 'resolved'
  `).get(username, author) as { n: number; tp_count: number } | undefined;

  if (!row || row.n < 5) return null;
  return { precision: row.tp_count / row.n, n: row.n };
}

// ── Core shadow evaluation ────────────────────────────────────────────────────

async function runShadowEval(username: string, log: typeof console): Promise<void> {
  const runId  = randomUUID();
  const runAt  = new Date().toISOString();

  // 1. Load VP context
  const vpCtx = getVpContext(username);
  if (!vpCtx) {
    log.info(`[CoPilotShadow] ${username}: no VP snapshot — skipping`);
    return;
  }

  // 2. Load strategy
  const rawRules = loadStrategy(username);
  if (!rawRules || rawRules.length === 0) {
    log.info(`[CoPilotShadow] ${username}: no strategy — skipping`);
    return;
  }

  const rules = rawRules as StrategyRule[];
  const activeRules = rules.filter(r => r.enabled && r.category !== "ignorieren");
  if (activeRules.length === 0) return;

  // 3. Build local recently-voted buffer
  const recentlyVoted = getRecentlyVotedKeys(username);

  // 4. Fetch posts for all authors (batched, 5 concurrent)
  const authors  = [...new Set(activeRules.map(r => r.username))];
  const postMap  = new Map<string, PostOpportunity[]>();
  const BATCH    = 5;

  for (let i = 0; i < authors.length; i += BATCH) {
    const batch   = authors.slice(i, i + BATCH);
    const results = await Promise.allSettled(
      batch.map(a => fetchRecentPostsWithVotes(a, username))
    );
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === "fulfilled") {
        // Apply local audit buffer
        const posts = r.value.map(p => {
          const key = `${p.author}/${p.permlink}`;
          if (!p.alreadyVoted && recentlyVoted.has(key)) {
            return { ...p, alreadyVoted: true, eligible: false };
          }
          return p;
        });
        postMap.set(batch[j], posts);
      }
    }
  }

  // 5. Evaluate each rule → build shadow decisions
  const rows: ShadowRow[] = [];
  let remainingBudgetBps  = vpCtx.budgetBps;
  const decisionModel     = copilotConfig.decisionModel;
  // v3's own gate verdict per row id — the operative `decision` may be gated by
  // another model, but v3's vb_model_predictions row must record v3's verdict.
  const v3VerdictById = new Map<string, "would_vote" | "skip_score">();

  // v5 shadow model (research): needs a fitted calibration (v5Training at startup /
  // after resolver runs) — without one v5 writes no rows. Results are keyed by
  // author/permlink for the dual-write below; per ADR-006 v5 adds NO columns to
  // vb_copilot_shadow_runs and lands exclusively in vb_model_predictions.
  const v5Cal    = getActiveV5Calibration();
  const v5ByPost = new Map<string, V5Logged>();

  // Sort rules by priority (mirrors buildVotePlan sort)
  const PRIORITY: Record<StrategyCategory, number> = {
    immer_voten: 50, lieblingsautor: 40, bevorzugt: 30, normal: 20, niedrig: 10, ignorieren: 0,
  };
  const sortedRules = [...activeRules].sort(
    (a, b) => PRIORITY[b.category] - PRIORITY[a.category]
  );

  // Author-yield model (ADR-009): built ONCE per user run from realized votes;
  // null when the voter's history is too thin — every author is then neutral.
  const yieldModel = buildAuthorYieldModel(username);
  const yieldSignal = (s: AuthorYieldStats | undefined) => s === undefined ? null : {
    multiplier: s.multiplier, postMean: s.postMean, rawMean: s.rawMean,
    nEff: s.nEff, confidence: s.confidence,
  };

  for (const rule of sortedRules) {
    const posts      = postMap.get(rule.username) ?? [];
    const weightBps  = Math.round(rule.maxWeightPct * 100);
    const costBps    = vpCostBps(weightBps);
    const whale      = getWhaleSignal(rule.username);
    const authorYield = yieldModel?.authors.get(rule.username);

    const baseSignals = {
      vpBpsAtRun:        vpCtx.vpBps,
      vpBudgetBps:       vpCtx.budgetBps,
      remainingBudgetBps,
      opportunityGate:   OPPORTUNITY_GATE,
      decision_model:    decisionModel,
      whaleSignal:       whale,
    };

    if (posts.length === 0) {
      rows.push({
        id: randomUUID(), run_id: runId, username, run_at: runAt,
        decision:             "skip_no_posts",
        author:               rule.username,
        permlink:             null, title: null,
        category:             rule.category,
        post_score:           null,
        score_gate:           OPPORTUNITY_GATE,
        suggested_weight_bps: weightBps,
        vp_cost_bps:          costBps,
        expected_vote_usd:    null,
        reasons_json:         null,
        skip_reason:          "No recent posts found for author",
        vp_bps_at_run:        vpCtx.vpBps,
        vp_budget_bps:        vpCtx.budgetBps,
        signals_json:         JSON.stringify({ ...baseSignals, score_version: 'v3' }),
      });
      continue;
    }

    // Check if best post is already voted
    const alreadyVotedPosts = posts.filter(p => p.alreadyVoted);
    const eligible = posts.filter(p => p.eligible && !p.alreadyVoted);

    if (eligible.length === 0 && alreadyVotedPosts.length > 0) {
      const p = alreadyVotedPosts[0];
      rows.push({
        id: randomUUID(), run_id: runId, username, run_at: runAt,
        decision:             "skip_already_voted",
        author:               rule.username,
        permlink:             p.permlink,
        title:                p.title,
        category:             rule.category,
        post_score:           p.postScore,
        score_gate:           OPPORTUNITY_GATE,
        suggested_weight_bps: weightBps,
        vp_cost_bps:          costBps,
        expected_vote_usd:    null,
        reasons_json:         null,
        skip_reason:          "Best post already voted",
        vp_bps_at_run:        vpCtx.vpBps,
        vp_budget_bps:        vpCtx.budgetBps,
        signals_json:         JSON.stringify({ ...baseSignals, ageMinutes: p.ageMinutes, remainingHours: p.remainingHours, score_version: 'v3' }),
      });
      continue;
    }

    if (eligible.length === 0) {
      rows.push({
        id: randomUUID(), run_id: runId, username, run_at: runAt,
        decision:             "skip_no_posts",
        author:               rule.username,
        permlink:             null, title: null,
        category:             rule.category,
        post_score:           null,
        score_gate:           OPPORTUNITY_GATE,
        suggested_weight_bps: weightBps,
        vp_cost_bps:          costBps,
        expected_vote_usd:    null,
        reasons_json:         null,
        skip_reason:          "No eligible posts (all expired or self-posts below min age)",
        vp_bps_at_run:        vpCtx.vpBps,
        vp_budget_bps:        vpCtx.budgetBps,
        signals_json:         JSON.stringify({ ...baseSignals, score_version: 'v3' }),
      });
      continue;
    }

    // Score all eligible posts with composite opportunity score v3, pick best
    const authorAvgSpPerVp  = getAuthorAvgSpPerVp(username, rule.username);
    const shadowPrec        = getAuthorShadowPrecision(username, rule.username);
    const scored = eligible.map(p => ({
      post: p,
      opp:  calcOpportunityScore({
        ageMinutes:            p.ageMinutes,
        remainingHours:        p.remainingHours,
        category:              rule.category,
        pendingPayoutSbd:      p.pendingPayoutSbd,
        whaleCount:            whale?.whaleCount ?? undefined,
        authorAvgSpPerVp,
        authorShadowPrecision: shadowPrec?.precision,
        authorShadowN:         shadowPrec?.n,
        isSelfPost:            p.isSelfPost,
      }),
    })).sort((a, b) => b.opp.finalScore - a.opp.finalScore);

    const best    = scored[0].post;
    const oppResult = scored[0].opp;

    // ── Shadow model v4 (research) — scored independently on the SAME candidate set.
    // v3 logs its best post; v4 scores THAT post for a true per-candidate side-by-side,
    // and also ranks all eligible itself so divergent picks are visible (analysis only —
    // the resolved outcome on the row belongs to v3's pick). v4 never broadcasts.
    const v4Scored = eligible
      .map(p => ({ p, v4: calcOpportunityScoreV4(buildV4Params(rule.category, p, whale)) }))
      .sort((a, b) => b.v4.pGood - a.v4.pGood);
    const v4OnBest  = v4Scored.find(s => s.p.permlink === best.permlink)!.v4;
    const v4Pick    = v4Scored[0];
    const v4Row     = v4Fields(v4OnBest, {
      permlink: v4Pick.p.permlink,
      score:    v4Pick.v4.score,
      diverges: v4Pick.p.permlink !== best.permlink,
    });

    // ── Shadow model v5 (research) — EV over the SAME candidate set.
    // Symmetric to v4: v5 scores the logged candidate (its verdict is what the
    // resolver later labels) and ALSO ranks all eligible itself, so a divergent
    // pick is visible. Ranking is the half of v5 the arena could not see while it
    // only judged v3's pick. Reuses v4Scored: pGood per candidate is an input to
    // v5's EV, so no candidate is scored by v4 twice. Pure math, no chain calls.
    // calcOpportunityScoreV5 returns null when this voter has no fitted scale.
    if (v5Cal) {
      const v5Scored = v4Scored
        .flatMap(s => {
          const v5 = calcOpportunityScoreV5({
            voter:              username,
            author:             rule.username,
            category:           rule.category,
            ageMinutes:         s.p.ageMinutes,
            remainingHours:     s.p.remainingHours,
            pendingPayoutSbd:   s.p.pendingPayoutSbd,
            v4PGood:            s.v4.pGood,
            suggestedWeightBps: weightBps,
          }, v5Cal);
          return v5 ? [{ permlink: s.p.permlink, v5 }] : [];
        });

      const v5Logged = pickV5Logged(v5Scored, best.permlink);
      if (v5Logged) v5ByPost.set(`${rule.username}/${best.permlink}`, v5Logged);
    }

    // Opportunity gate check — gated by the configured decision model (ADR-008).
    // v3's verdict is kept per row so its model-prediction row stays honest even
    // when v4 makes the operative call.
    const rowId      = randomUUID();
    const v3Verdict  = oppResult.wouldAct ? "would_vote" as const : "skip_score" as const;
    v3VerdictById.set(rowId, v3Verdict);
    // User-pinned rules (immer_voten) bypass the score gate — "always vote" is
    // an explicit user instruction, not a model decision. All models still
    // record their own verdicts in vb_model_predictions, so the arena stays honest.
    const pinned     = rule.category === "immer_voten";
    const gatePassed = pinned || (decisionModel === "v4" ? v4OnBest.wouldAct : oppResult.wouldAct);
    const gateSkipReason = decisionModel === "v4"
      ? (v4OnBest.hardSkip ?? `v4 pGood ${v4OnBest.pGood.toFixed(3)} < threshold ${v4OnBest.threshold}`)
      : (oppResult.skipReason ?? `opportunityScore ${oppResult.finalScore} < gate ${OPPORTUNITY_GATE}`);

    if (!gatePassed) {
      rows.push({
        id: rowId, run_id: runId, username, run_at: runAt,
        decision:             "skip_score",
        ...v4Row,
        author:               rule.username,
        permlink:             best.permlink,
        title:                best.title,
        category:             rule.category,
        post_score:           oppResult.finalScore,
        score_gate:           OPPORTUNITY_GATE,
        suggested_weight_bps: weightBps,
        vp_cost_bps:          costBps,
        expected_vote_usd:    Math.round((weightBps / 10_000) * vpCtx.voteUsd * 10_000) / 10_000,
        reasons_json:         null,
        skip_reason:          gateSkipReason,
        vp_bps_at_run:        vpCtx.vpBps,
        vp_budget_bps:        vpCtx.budgetBps,
        signals_json:         JSON.stringify({
          ...baseSignals,
          score_version:         'v3',
          ageMinutes:            best.ageMinutes,
          remainingHours:        best.remainingHours,
          pendingPayoutSbd:      best.pendingPayoutSbd,
          authorAvgSpPerVp,
          authorYield:           yieldSignal(authorYield),
          opportunityScore:      oppResult.finalScore,
          opportunityScoreRaw:   oppResult.score,
          opportunityComponents: oppResult.components,
          authorShadowPrecision: shadowPrec,
          activeVotesCount:      best.activeVotesCount,
          community:             best.community,
          isSelfPost:            best.isSelfPost,
        }),
      });
      continue;
    }

    // Budget check
    if (costBps > remainingBudgetBps) {
      rows.push({
        id: rowId, run_id: runId, username, run_at: runAt,
        decision:             "skip_budget",
        ...v4Row,
        author:               rule.username,
        permlink:             best.permlink,
        title:                best.title,
        category:             rule.category,
        post_score:           oppResult.finalScore,
        score_gate:           OPPORTUNITY_GATE,
        suggested_weight_bps: weightBps,
        vp_cost_bps:          costBps,
        expected_vote_usd:    Math.round((weightBps / 10_000) * vpCtx.voteUsd * 10_000) / 10_000,
        reasons_json:         null,
        skip_reason:          `VP budget exhausted — need ${costBps} BPS, only ${remainingBudgetBps} BPS remaining`,
        vp_bps_at_run:        vpCtx.vpBps,
        vp_budget_bps:        vpCtx.budgetBps,
        signals_json:         JSON.stringify({
          ...baseSignals,
          score_version:         'v3',
          ageMinutes:            best.ageMinutes,
          remainingHours:        best.remainingHours,
          pendingPayoutSbd:      best.pendingPayoutSbd,
          authorAvgSpPerVp,
          opportunityScore:      oppResult.finalScore,
          opportunityScoreRaw:   oppResult.score,
          opportunityComponents: oppResult.components,
          activeVotesCount:      best.activeVotesCount,
          community:             best.community,
        }),
      });
      continue;
    }

    // ✓ Would vote
    const expectedVoteUsd = Math.round((weightBps / 10_000) * vpCtx.voteUsd * 10_000) / 10_000;
    const reasons: string[] = [];
    if (rule.selectionReasons?.length) reasons.push(...rule.selectionReasons.slice(0, 2));
    reasons.push(`Kategorie: ${rule.category} — opportunityScore ${oppResult.finalScore}`);
    if (pinned) reasons.push("Vom Nutzer gepinnt (immer voten) — Score-Gate übersprungen, votet mit konfiguriertem Gewicht");
    if (decisionModel === "v4") {
      reasons.push(`Entscheidung v4: pGood ${(v4OnBest.pGood * 100).toFixed(0)} % ≥ Schwelle ${(v4OnBest.threshold * 100).toFixed(0)} %`);
    }
    if (oppResult.components.timing >= 8) reasons.push("Optimales Curation-Fenster (10–30 min)");
    if (oppResult.components.signalCurators > 0) reasons.push(`Signal-Kuratoren: +${oppResult.components.signalCurators} Pts`);
    if (oppResult.components.payoutSweetspot >= 20) reasons.push("Payout-Sweetspot: frühzeitig im Pool");
    if (shadowPrec && shadowPrec.precision >= 0.70) reasons.push(`Autor-Qualität nachgewiesen: ${Math.round(shadowPrec.precision * 100)}% (n=${shadowPrec.n})`);
    if (best.community) reasons.push(`Community: ${best.community}`);
    if (best.warning) reasons.push(best.warning);

    remainingBudgetBps -= costBps;

    rows.push({
      id: rowId, run_id: runId, username, run_at: runAt,
      decision:             "would_vote",
      ...v4Row,
      author:               rule.username,
      permlink:             best.permlink,
      title:                best.title,
      category:             rule.category,
      post_score:           oppResult.finalScore,
      score_gate:           OPPORTUNITY_GATE,
      suggested_weight_bps: weightBps,
      vp_cost_bps:          costBps,
      expected_vote_usd:    expectedVoteUsd,
      reasons_json:         JSON.stringify(reasons),
      skip_reason:          null,
      vp_bps_at_run:        vpCtx.vpBps,
      vp_budget_bps:        vpCtx.budgetBps,
      signals_json:         JSON.stringify({
        ...baseSignals,
        score_version:         'v3',
        ageMinutes:            best.ageMinutes,
        remainingHours:        best.remainingHours,
        pendingPayoutSbd:      best.pendingPayoutSbd,
        authorAvgSpPerVp,
        authorYield:           yieldSignal(authorYield),
        opportunityScore:      oppResult.finalScore,
        opportunityScoreRaw:   oppResult.score,
        opportunityComponents: oppResult.components,
        authorShadowPrecision: shadowPrec,
        activeVotesCount:      best.activeVotesCount,
        community:             best.community,
        isSelfPost:            best.isSelfPost,
        whaleSignal:           whale,
      }),
    });
  }

  // 6. Persist all rows in one transaction
  if (rows.length === 0) return;

  const insert = getDb().prepare(`
    INSERT INTO vb_copilot_shadow_runs (
      id, run_id, username, run_at, decision,
      author, permlink, title, category,
      post_score, score_gate, suggested_weight_bps, vp_cost_bps, expected_vote_usd,
      reasons_json, skip_reason, vp_bps_at_run, vp_budget_bps, signals_json,
      v4_score, v4_decision, v4_components, v4_version,
      author_prior_used, author_history_available
    ) VALUES (
      @id, @run_id, @username, @run_at, @decision,
      @author, @permlink, @title, @category,
      @post_score, @score_gate, @suggested_weight_bps, @vp_cost_bps, @expected_vote_usd,
      @reasons_json, @skip_reason, @vp_bps_at_run, @vp_budget_bps, @signals_json,
      @v4_score, @v4_decision, @v4_components, @v4_version,
      @author_prior_used, @author_history_available
    )
  `);

  // V4_NULL first so rows without a candidate still bind the v4 params (never undefined).
  // Phase 2 dual-write: every candidate-bearing decision is mirrored into the
  // long-format vb_model_predictions table (one row per model, skips included —
  // needed for recall / false-negative analysis). Same semantics as the startup
  // backfill in chain/modelPredictions.ts; vb_copilot_shadow_runs stays the
  // source of truth for existing readers (ADR-006, strictly additive).
  const db = getDb();
  db.transaction(() => {
    for (const row of rows) insert.run({ ...V4_NULL, ...row });
    for (const row of rows) {
      if (!row.author || !row.permlink) continue;
      // v3 records its OWN gate verdict where one was evaluated (may differ from
      // the operative decision since v4 gates it — ADR-008). Pipeline-level skips
      // (no_posts / already_voted) have no verdict and fall through unchanged.
      const v3Decision = v3VerdictById.get(row.id) ?? row.decision;
      upsertModelPrediction(db, {
        decisionId:         row.id,
        model:              "v3",
        contextKind:        "decision",
        voter:              row.username,
        author:             row.author,
        permlink:           row.permlink,
        decisionType:       v3Decision,
        wouldVote:          v3Decision === "would_vote" ? 1 : 0,
        score:              row.post_score,
        suggestedWeightBps: row.suggested_weight_bps,
        expectedValueSbd:   row.expected_vote_usd,
        rawJson:            row.signals_json,
        predictedAt:        row.run_at,
      });
      // v4 shares the decision_id; weight/EV stay NULL — v4 scores quality only.
      if (row.v4_decision != null) {
        upsertModelPrediction(db, {
          decisionId:   row.id,
          model:        "v4",
          modelVersion: row.v4_version ?? null,
          contextKind:  "decision",
          voter:        row.username,
          author:       row.author,
          permlink:     row.permlink,
          decisionType: row.v4_decision,
          wouldVote:    row.v4_decision === "would_vote" ? 1 : 0,
          score:        row.v4_score ?? null,
          rawJson:      row.v4_components ?? null,
          predictedAt:  row.run_at,
        });
      }
      // v5 shares the decision_id too and lands ONLY here (ADR-006: no legacy
      // columns). predicted_sp carries its EV scaled to the planner weight.
      const v5Logged = v5ByPost.get(`${row.author}/${row.permlink}`);
      if (v5Logged) {
        const v5 = v5Logged.result;
        upsertModelPrediction(db, {
          decisionId:         row.id,
          model:              "v5",
          modelVersion:       v5.version,
          contextKind:        "decision",
          voter:              row.username,
          author:             row.author,
          permlink:           row.permlink,
          decisionType:       v5.hardSkip != null ? "skip_hard" : v5.wouldAct ? "would_vote" : "skip_score",
          wouldVote:          v5.wouldAct ? 1 : 0,
          predictedSp:        v5.predictedSp,
          score:              v5.score,
          suggestedWeightBps: row.suggested_weight_bps,
          rawJson:            JSON.stringify({
            ...v5.components,
            evSpPerVp: v5.evSpPerVp, threshold: v5.threshold, hardSkip: v5.hardSkip,
            independentBest: v5Logged.independentBest,
          }),
          predictedAt:        row.run_at,
        });
      }
    }
  })();

  const wouldVote = rows.filter(r => r.decision === "would_vote").length;
  const skipped   = rows.length - wouldVote;
  const cm = getPostCacheMetrics();
  log.info(
    `[CoPilotShadow] ${username}: run ${runId.slice(0, 8)} — ` +
    `${wouldVote} would-vote, ${skipped} skipped, VP=${(vpCtx.vpBps / 100).toFixed(1)}% ` +
    `budget=${(vpCtx.budgetBps / 100).toFixed(1)}% | ` +
    `postCache hits=${cm.hits} misses=${cm.misses} hitRate=${cm.hitRatePct}% avgAge=${cm.avgHitAgeMs}ms`
  );

  // ── Phase B: autonomous execution ─────────────────────────────────────────
  // Fresh would_vote decisions from THIS run become real broadcasts — but only
  // for users who explicitly opted in (copilot_autonomy). The executor re-checks
  // settings, consent, caps and broadcast policy on every single vote.
  const voteCandidates = rows
    .filter(r => r.decision === "would_vote" && r.author && r.permlink && r.suggested_weight_bps)
    .map(r => {
      // v4 quality for the weight optimizer — pGood/threshold live in v4_components.
      let v4PGood: number | null = null, v4Threshold: number | null = null;
      try {
        const comp = r.v4_components ? JSON.parse(r.v4_components) as { pGood?: number; threshold?: number } : null;
        v4PGood     = comp?.pGood ?? null;
        v4Threshold = comp?.threshold ?? null;
      } catch { /* degraded: optimizer falls back to the base weight */ }
      return {
        rowId:     r.id,
        author:    r.author!,
        permlink:  r.permlink!,
        weightBps: r.suggested_weight_bps!,
        category:  r.category,
        pinned:    r.category === "immer_voten",
        v4PGood, v4Threshold,
        yieldMultiplier: yieldModel?.authors.get(r.author!)?.multiplier ?? null,
      };
    });
  if (voteCandidates.length > 0) {
    try {
      await executeCopilotVotes({
        username,
        runId,
        vpBps:            vpCtx.vpBps,
        fullPowerVoteUsd: vpCtx.voteUsd,
        candidates:       voteCandidates,
        log,
      });
    } catch (err) {
      log.warn(`[CoPilotShadow] ${username}: executor error`, err);
    }
  }
}

// ── Users to evaluate: those with auto_vote consent + strategy ────────────────

function getEligibleUsers(): string[] {
  const db = getDb();
  // Users with granted auto_vote consent whose CoPilot switch is on
  // (user_settings.copilot_enabled: NULL/1 = on, 0 = off — the per-user
  // master switch from the dashboard; also the Phase-B executor kill switch).
  const rows = db.prepare(`
    SELECT DISTINCT c.username FROM consents c
    LEFT JOIN user_settings us ON us.username = c.username
    WHERE c.type = 'auto_vote' AND c.status = 'granted' AND c.revoked_at IS NULL
      AND COALESCE(us.copilot_enabled, 1) = 1
  `).all() as Array<{ username: string }>;

  // Filter to those who also have a strategy configured
  return rows
    .map(r => r.username)
    .filter(u => {
      const row = db.prepare("SELECT 1 FROM strategy_rules WHERE username = ?").get(u);
      return Boolean(row);
    });
}

// ── Run stats ─────────────────────────────────────────────────────────────────

export interface ShadowScannerStats {
  lastRunAt:         string | null;
  lastRunDurationMs: number | null;
  lastUserCount:     number | null;
  lastWouldVote:     number | null;
  lastSkipped:       number | null;
  totalRuns:         number;
}

const _shadowStats: ShadowScannerStats = {
  lastRunAt: null, lastRunDurationMs: null, lastUserCount: null,
  lastWouldVote: null, lastSkipped: null, totalRuns: 0,
};

export function getShadowScannerStats(): ShadowScannerStats { return { ..._shadowStats }; }

// ── Job runner ────────────────────────────────────────────────────────────────

const INTERVAL_MS = 30 * 60 * 1_000; // 30 minutes

let _timer: ReturnType<typeof setTimeout> | null = null;
let _started = false;

export async function runCopilotShadow(log: typeof console = console): Promise<void> {
  const runStart = Date.now();
  const users    = getEligibleUsers();
  if (users.length === 0) {
    log.info("[CoPilotShadow] No eligible users (auto_vote consent + strategy required)");
    return;
  }

  log.info(`[CoPilotShadow] Starting shadow run for ${users.length} user(s): ${users.join(", ")}`);

  let totalWouldVote = 0;
  let totalSkipped   = 0;

  for (const username of users) {
    try {
      await runShadowEval(username, log);
      // tally from last vb_copilot_shadow_runs entries for this run
      const db = getDb();
      const recent = db.prepare(`
        SELECT decision FROM vb_copilot_shadow_runs
        WHERE username = ? AND run_at >= datetime('now', '-2 minutes')
      `).all(username) as Array<{ decision: string }>;
      totalWouldVote += recent.filter(r => r.decision === "would_vote").length;
      totalSkipped   += recent.filter(r => r.decision !== "would_vote").length;
    } catch (err) {
      log.warn(`[CoPilotShadow] Error evaluating ${username}:`, err);
    }
  }

  _shadowStats.lastRunAt         = new Date().toISOString();
  _shadowStats.lastRunDurationMs = Date.now() - runStart;
  _shadowStats.lastUserCount     = users.length;
  _shadowStats.lastWouldVote     = totalWouldVote;
  _shadowStats.lastSkipped       = totalSkipped;
  _shadowStats.totalRuns++;
}

export function startCopilotShadow(log: typeof console = console): void {
  if (_started) return;
  _started = true;

  function schedule(): void {
    _timer = setTimeout(async () => {
      try { await runCopilotShadow(log); } catch (err) { log.warn("[CoPilotShadow] run error:", err); }
      schedule();
    }, INTERVAL_MS);
  }

  // First run offset by 5 min so VpSampler has data before we try to read it
  setTimeout(() => {
    runCopilotShadow(log).catch(err => log.warn("[CoPilotShadow] initial run error:", err));
    schedule();
  }, 5 * 60 * 1_000);

  log.info("[CoPilotShadow] Started — shadow runs every 30 min (first in 5 min)");
}

export function stopCopilotShadow(): void {
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _started = false;
}
