/**
 * Counterfactual Curation — Phase 1 of the v5 plan
 * =================================================
 * Computes the curation SP a HYPOTHETICAL vote would have realized on a settled
 * post, from the post's final active_votes list. This turns shadow decisions
 * (would_vote AND skips) into exactly-labeled training data for the v5 model —
 * replacing the "post payout ≥ 1 SBD" proxy, which measurably does NOT rank
 * curation efficiency (see DevLog 2026-07-04).
 *
 * Mechanics (validated empirically 2026-07-04 on real settled posts):
 * Steem assigns each vote a curation `weight` following a square-root curve over
 * cumulative rshares: w_i ≈ C × (√(R_before + r_i) − √R_before), with C constant
 * per post (observed spread ≈ ±15% across 4 orders of magnitude in rshares).
 * Votes inside the 5-minute reverse-auction window are additionally scaled down.
 * Curator payout share = w_i / Σw. We therefore:
 *
 *   1. Estimate C robustly (median over votes older than the auction window).
 *   2. Insert the hypothetical vote at its would-have-voted time to get R_before.
 *   3. w_me = C × (√(R_before + r_me) − √R_me_before) × auctionPenalty(age).
 *   4. cf_sp = finalPayout × CURATION_FACTOR × w_me / (Σw + w_me) / sbdPerSteem.
 *
 * The voter's hypothetical rshares (r_me) come from their own recent REAL votes:
 * chain-assigned rshares per weight-percent, VP-normalized where VP is known
 * (vb_global_vote_outcomes.my_vote_rshares — persisted by enrichCurationEstimates).
 *
 * Labels are RAW (no bias correction), matching the raw validation estimates —
 * see ADR-007 for the raw-vs-display separation.
 */

// Same effective curation fraction as the validated weight model
// (globalVoteOutcomes.ts / steemPendingCuration.ts).
const CURATION_FACTOR = 0.20;

// Steem reverse-auction window: curation weight scales ~linearly up to 5 min.
const AUCTION_WINDOW_MIN = 5;

// Votes must be at least this old (minutes after post creation) to be used for
// estimating the curve constant C — auction-window votes would bias C downward.
const C_ESTIMATE_MIN_AGE_MIN = 6;

export interface SnapshotVote {
  v: string;   // voter
  r: number;   // rshares (chain int, may exceed 2^53 marginally — REAL precision ok for labels)
  w: number;   // curation weight assigned by the chain
  p: number;   // percent (vote weight bps, signed)
  t: string;   // ISO time of the vote
}

export interface CounterfactualParams {
  votes:            SnapshotVote[];  // settled active_votes (any order)
  postCreatedAt:    string;          // ISO
  finalPayoutSbd:   number;          // settled total (author + curator)
  myRshares:        number;          // hypothetical rshares of our vote
  myVoteTimeIso:    string;          // when the shadow run would have voted
  sbdPerSteem:      number;
}

export interface CounterfactualResult {
  curationSp: number;   // estimated realized curation SP for the hypothetical vote
  share:      number;   // w_me / (Σw + w_me)
  method:     string;   // provenance tag for the label
  curveC:     number;   // estimated per-post curve constant (diagnostics)
}

const ms = (iso: string) => new Date(iso).getTime();

function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Linear reverse-auction penalty: 0 at post creation → 1 at 5 min. */
export function auctionPenalty(ageMinutes: number): number {
  if (ageMinutes >= AUCTION_WINDOW_MIN) return 1;
  if (ageMinutes <= 0) return 0;
  return ageMinutes / AUCTION_WINDOW_MIN;
}

/**
 * Estimate the per-post sqrt-curve constant C = w / (√(R+r) − √R), median over
 * votes safely past the auction window. Returns NaN when no eligible votes exist.
 */
export function estimateCurveConstant(votes: SnapshotVote[], postCreatedAt: string): number {
  const created = ms(postCreatedAt);
  const sorted  = [...votes]
    .filter(v => v.r > 0 && v.w > 0)
    .sort((a, b) => ms(a.t) - ms(b.t));

  let R = 0;
  const cs: number[] = [];
  for (const v of sorted) {
    const ageMin = (ms(v.t) - created) / 60_000;
    const dSqrt  = Math.sqrt(R + v.r) - Math.sqrt(R);
    if (ageMin >= C_ESTIMATE_MIN_AGE_MIN && dSqrt > 0) cs.push(v.w / dSqrt);
    R += v.r;
  }
  return median(cs);
}

/**
 * Counterfactual curation SP for a hypothetical vote on a settled post.
 * Returns null when the post has no usable vote data (empty list, zero payout,
 * or no curve constant estimable — e.g. every vote inside the auction window).
 */
export function computeCounterfactual(p: CounterfactualParams): CounterfactualResult | null {
  // Settled at zero (below dust threshold / fully declined): the counterfactual
  // curation is exactly 0 — a REAL negative label, not missing data. Dropping
  // these would bias the training set toward positives.
  if (p.finalPayoutSbd <= 0) {
    return { curationSp: 0, share: 0, method: "sqrt_v1_zero", curveC: 0 };
  }
  if (p.sbdPerSteem <= 0 || p.myRshares <= 0) return null;
  const positives = p.votes.filter(v => v.r > 0 || v.w > 0);
  if (positives.length === 0) return null;

  const C = estimateCurveConstant(p.votes, p.postCreatedAt);
  if (!Number.isFinite(C) || C <= 0) return null;

  // R accumulated by votes cast BEFORE our hypothetical vote time
  const myMs = ms(p.myVoteTimeIso);
  let rBefore = 0, sumW = 0;
  for (const v of p.votes) {
    if (v.r > 0 && ms(v.t) < myMs) rBefore += v.r;
    if (v.w > 0) sumW += v.w;
  }

  const ageMin  = (myMs - ms(p.postCreatedAt)) / 60_000;
  const penalty = auctionPenalty(ageMin);
  const wMe     = C * (Math.sqrt(rBefore + p.myRshares) - Math.sqrt(rBefore)) * penalty;
  if (!(wMe > 0)) return null;

  const share = wMe / (sumW + wMe);
  const curationSp = p.finalPayoutSbd * CURATION_FACTOR * share / p.sbdPerSteem;

  return {
    curationSp: Math.round(curationSp * 1e6) / 1e6,
    share:      Math.round(share * 1e6) / 1e6,
    method:     "sqrt_v1",
    curveC:     Math.round(C * 1e4) / 1e4,
  };
}

// ── Voter rshares calibration ─────────────────────────────────────────────────
// r_me for a hypothetical vote = rUnit × weightBps × (vpBps/10000), where rUnit is
// the voter's chain-assigned rshares per weight-bps at 100% VP, estimated from
// their own recent real votes (my_vote_rshares persisted by enrichCurationEstimates).

interface DbLike {
  prepare(sql: string): { all(...p: unknown[]): unknown[] };
}

export function voterRsharesPerBps(db: DbLike, voter: string): number | null {
  const rows = db.prepare(`
    SELECT my_vote_rshares AS r, weight_bps AS wbps, vp_at_vote_bps AS vp
    FROM vb_global_vote_outcomes
    WHERE voter = ? AND my_vote_rshares IS NOT NULL AND my_vote_rshares > 0 AND weight_bps > 0
    ORDER BY voted_at DESC LIMIT 50
  `).all(voter) as Array<{ r: number; wbps: number; vp: number | null }>;

  if (rows.length >= 3) {
    const units = rows.map(row => {
      const vpFactor = row.vp != null && row.vp > 0 ? row.vp / 10_000 : 1; // VP unknown → assume full
      return row.r / (row.wbps * vpFactor);
    });
    const u = median(units);
    if (Number.isFinite(u) && u > 0) return u;
  }

  // Fallback: the voter's real votes observed in settled post snapshots.
  // VP at their cast time is unknown → the median over many votes absorbs the
  // VP band (slightly noisier than the GVO path, adequate for labels).
  const snap = db.prepare(`
    SELECT CAST(json_extract(je.value, '$.r') AS REAL) AS r,
           CAST(json_extract(je.value, '$.p') AS REAL) AS p
    FROM vb_post_vote_snapshots s, json_each(s.votes_json) je
    WHERE json_extract(je.value, '$.v') = ?
      AND CAST(json_extract(je.value, '$.r') AS REAL) > 0
      AND CAST(json_extract(je.value, '$.p') AS REAL) > 0
    ORDER BY s.captured_at DESC LIMIT 100
  `).all(voter) as Array<{ r: number; p: number }>;
  if (snap.length < 3) return null;
  const u = median(snap.map(row => row.r / row.p));
  return Number.isFinite(u) && u > 0 ? u : null;
}

export function hypotheticalRshares(rUnit: number, weightBps: number, vpBps: number | null): number {
  const vpFactor = vpBps != null && vpBps > 0 ? vpBps / 10_000 : 1;
  return rUnit * weightBps * vpFactor;
}
