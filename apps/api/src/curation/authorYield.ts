/**
 * Author Yield — realized curation efficiency per author
 * ======================================================
 * Phase 1 of the curation optimization plan (ADR-009). Estimates, per author,
 * how much curation SP one full-power full-weight vote on their posts has
 * actually returned — and turns that into a bounded multiplier for the weight
 * optimizer's v4-quality headroom (copilotExecutor.computeOptimizedWeightBps).
 *
 * Statistical model — empirical-Bayes Normal shrinkage over decayed data:
 *
 *   observation   y_i = realized_sp / (weight_share × vp_share)   [SP / full vote]
 *   decay weight  d_i = 0.5^(ageDays_i / halfLifeDays)
 *   n_eff         = Σ d_i                    (effective sample size)
 *   author mean   ȳ_a = Σ d_i·y_i / n_eff
 *   posterior     ŷ_a = (n_eff·ȳ_a + k·ȳ_g) / (n_eff + k)
 *   posterior var σ̂²_a = σ²_g / (n_eff + k)
 *   confidence    c   = n_eff / (n_eff + k)
 *   multiplier    m   = clamp(ŷ_a / ȳ_g, floor, ceil)   (neutral 1 without data)
 *
 * Why this and not a Wilson-style interval: yields are continuous SP amounts,
 * not binomial successes — the Normal-Normal model is the continuous analog and
 * folds confidence (shrinkage weight), sample size (n_eff) and recency (decay)
 * into ONE estimator instead of three bolted-on heuristics. Small or stale
 * samples automatically shrink toward the global mean, so a few lucky votes
 * cannot inflate an author. Observations are winsorized at a multiple of the
 * decayed global MEDIAN (robust anchor — a mean anchor would be contaminated
 * by the very outliers the cap exists to tame), so one whale-lottery payout
 * cannot dominate either.
 *
 * Extensibility: postMean/postVar per author are exposed precisely so a future
 * Thompson-sampling bandit can draw ŷ_a ~ N(postMean, postVar) instead of using
 * the point estimate — the executor-facing multiplier contract stays unchanged.
 *
 * All parameters come from copilotConfig.yield (env-tunable, central). No
 * author is ever hardcoded; every author is scored from vb_global_vote_outcomes.
 */

import { getDb } from "../db/index.js";
import { copilotConfig } from "../config.js";

export type YieldConfig = typeof copilotConfig.yield;

export interface YieldObservation {
  yieldSpPerFullVote: number;  // realized SP normalized to 100% weight at 100% VP
  ageDays:            number;  // now − voted_at
}

export interface AuthorYieldStats {
  author:     string;
  n:          number;   // raw observation count
  nEff:       number;   // decayed effective sample size
  rawMean:    number;   // decayed mean before shrinkage
  postMean:   number;   // posterior mean (shrunk toward global)
  postVar:    number;   // posterior variance — Thompson-sampling ready
  confidence: number;   // n_eff / (n_eff + k) ∈ [0, 1)
  multiplier: number;   // clamp(postMean / globalMean, floor, ceil)
}

export interface AuthorYieldModel {
  globalMean: number;   // decayed, winsorized global yield of this voter
  globalVar:  number;
  totalN:     number;   // realized observations the model is built on
  authors:    Map<string, AuthorYieldStats>;
}

// ── Pure math ─────────────────────────────────────────────────────────────────

export function decayWeight(ageDays: number, halfLifeDays: number): number {
  if (halfLifeDays <= 0) return 1;
  return Math.pow(0.5, Math.max(0, ageDays) / halfLifeDays);
}

export function winsorize(value: number, cap: number): number {
  return cap > 0 ? Math.min(value, cap) : value;
}

export interface ShrunkYield {
  n: number; nEff: number; rawMean: number;
  postMean: number; postVar: number; confidence: number;
}

/**
 * Decay-weighted empirical-Bayes shrinkage of one author's observations toward
 * the voter's global mean. Pure — observations are already winsorized upstream.
 */
export function shrinkAuthorYield(
  observations: YieldObservation[],
  globalMean:   number,
  globalVar:    number,
  cfg:          Pick<YieldConfig, "halfLifeDays" | "priorStrengthK">,
): ShrunkYield {
  let nEff = 0;
  let weightedSum = 0;
  for (const obs of observations) {
    const d = decayWeight(obs.ageDays, cfg.halfLifeDays);
    nEff        += d;
    weightedSum += d * obs.yieldSpPerFullVote;
  }
  const k       = Math.max(0, cfg.priorStrengthK);
  const rawMean = nEff > 0 ? weightedSum / nEff : globalMean;
  const denom   = nEff + k;
  return {
    n:          observations.length,
    nEff,
    rawMean,
    postMean:   denom > 0 ? (nEff * rawMean + k * globalMean) / denom : globalMean,
    postVar:    denom > 0 ? globalVar / denom : globalVar,
    confidence: denom > 0 ? nEff / denom : 0,
  };
}

/**
 * Bounded optimizer multiplier from the posterior mean. Neutral (1) when the
 * effective sample is too thin — unknown authors keep today's exact behavior.
 */
export function yieldMultiplier(
  shrunk:     Pick<ShrunkYield, "postMean" | "nEff">,
  globalMean: number,
  cfg:        Pick<YieldConfig, "minEffectiveN" | "multiplierFloor" | "multiplierCeil">,
): number {
  if (globalMean <= 0 || shrunk.nEff < cfg.minEffectiveN) return 1;
  const ratio = shrunk.postMean / globalMean;
  return Math.min(cfg.multiplierCeil, Math.max(cfg.multiplierFloor, ratio));
}

/** Decayed mean/variance over all (winsorized) observations of the voter. */
export function decayedGlobalStats(
  observations: YieldObservation[],
  halfLifeDays: number,
): { mean: number; variance: number; nEff: number } {
  let nEff = 0, sum = 0;
  for (const obs of observations) {
    const d = decayWeight(obs.ageDays, halfLifeDays);
    nEff += d;
    sum  += d * obs.yieldSpPerFullVote;
  }
  if (nEff <= 0) return { mean: 0, variance: 0, nEff: 0 };
  const mean = sum / nEff;
  let varSum = 0;
  for (const obs of observations) {
    const d = decayWeight(obs.ageDays, halfLifeDays);
    varSum += d * (obs.yieldSpPerFullVote - mean) ** 2;
  }
  return { mean, variance: varSum / nEff, nEff };
}

/** Decay-weighted median — the winsor anchor. Robust against the very outliers
 * the cap exists to tame (a mean anchor would be contaminated by them). */
export function decayedMedian(observations: YieldObservation[], halfLifeDays: number): number {
  if (observations.length === 0) return 0;
  const weighted = observations
    .map(o => ({ y: o.yieldSpPerFullVote, d: decayWeight(o.ageDays, halfLifeDays) }))
    .sort((a, b) => a.y - b.y);
  const half = weighted.reduce((s, w) => s + w.d, 0) / 2;
  let acc = 0;
  for (const w of weighted) {
    acc += w.d;
    if (acc >= half) return w.y;
  }
  return weighted[weighted.length - 1].y;
}

/** Full pure pipeline: per-author raw observations → model. Testable without DB. */
export function buildYieldModel(
  byAuthor: Map<string, YieldObservation[]>,
  cfg:      YieldConfig,
): AuthorYieldModel | null {
  const all: YieldObservation[] = [...byAuthor.values()].flat();
  if (all.length < cfg.minGlobalObservations) return null;

  // Pass 1: the winsor cap anchors on the decayed MEDIAN (outlier-robust);
  // pass 2: mean/variance on the capped data.
  const anchor = decayedMedian(all, cfg.halfLifeDays);
  if (anchor <= 0) return null;
  const cap = cfg.winsorMultiple * anchor;
  const capped = new Map<string, YieldObservation[]>();
  for (const [author, obs] of byAuthor) {
    capped.set(author, obs.map(o => ({ ...o, yieldSpPerFullVote: winsorize(o.yieldSpPerFullVote, cap) })));
  }
  const global = decayedGlobalStats([...capped.values()].flat(), cfg.halfLifeDays);
  if (global.mean <= 0) return null;

  const authors = new Map<string, AuthorYieldStats>();
  for (const [author, obs] of capped) {
    const shrunk = shrinkAuthorYield(obs, global.mean, global.variance, cfg);
    authors.set(author, {
      author,
      n:          shrunk.n,
      nEff:       round4(shrunk.nEff),
      rawMean:    round4(shrunk.rawMean),
      postMean:   round4(shrunk.postMean),
      postVar:    round4(shrunk.postVar),
      confidence: round4(shrunk.confidence),
      multiplier: round4(yieldMultiplier(shrunk, global.mean, cfg)),
    });
  }
  return { globalMean: round4(global.mean), globalVar: round4(global.variance), totalN: all.length, authors };
}

function round4(x: number): number { return Math.round(x * 10_000) / 10_000; }

// ── DB assembly ───────────────────────────────────────────────────────────────

/**
 * Builds the yield model for one voter from realized votes in
 * vb_global_vote_outcomes. Returns null when the voter's realized history is
 * too thin (cfg.minGlobalObservations) — callers then treat every author as
 * neutral (multiplier 1), i.e. exactly the pre-yield-layer behavior.
 */
export function buildAuthorYieldModel(
  voter: string,
  cfg:   YieldConfig = copilotConfig.yield,
  now:   Date = new Date(),
): AuthorYieldModel | null {
  const rows = getDb().prepare(`
    SELECT author, voted_at,
           realized_curation_sp AS sp,
           weight_bps,
           COALESCE(vp_at_vote_bps, vp_before_vote_bps, 10000) AS vp_bps
    FROM vb_global_vote_outcomes
    WHERE voter = ? AND realized_curation_sp IS NOT NULL AND weight_bps > 0
  `).all(voter) as Array<{ author: string; voted_at: string; sp: number; weight_bps: number; vp_bps: number }>;

  const nowMs = now.getTime();
  const byAuthor = new Map<string, YieldObservation[]>();
  for (const row of rows) {
    const votedMs = Date.parse(row.voted_at);
    if (!Number.isFinite(votedMs)) continue;
    const share = (row.weight_bps / 10_000) * (Math.max(1, row.vp_bps) / 10_000);
    if (share <= 0) continue;
    const obs: YieldObservation = {
      yieldSpPerFullVote: row.sp / share,
      ageDays:            Math.max(0, (nowMs - votedMs) / 86_400_000),
    };
    const list = byAuthor.get(row.author);
    if (list) list.push(obs); else byAuthor.set(row.author, [obs]);
  }
  return buildYieldModel(byAuthor, cfg);
}
