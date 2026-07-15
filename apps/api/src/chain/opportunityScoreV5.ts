/**
 * Opportunity Score v5 — "Expected Curation Value" (Research / Shadow Model)
 * ==========================================================================
 *
 * v5 is the third shadow model (after v3, v4). It changes the TARGET, not just
 * the weights: instead of classifying "will the post settle ≥ 1 SBD" (v4), it
 * predicts the realized curation efficiency of OUR hypothetical vote —
 * E[curation SP per full-weight vote] — and is trained on the exact
 * counterfactual labels from Phase 1 (cf_curation_sp, see
 * counterfactualCuration.ts and DevLog 2026-07-04).
 *
 * Why the target switch: on 1,223 realized votes the ≥1-SBD label measurably
 * did NOT rank curation efficiency (label-"bad" votes had HIGHER median
 * sp_per_vp than label-"good"). The efficiency drivers found there — author
 * identity (41% of variance), log(pending) (r = −0.37), log(delay) (r = −0.30)
 * — are exactly the terms of this model.
 *
 * Model form (multiplicative EV):
 *
 *   EV[sp/vp] = pGood(v4) × exp( voterMu + authorEffect + spline(delay)
 *                                + βp·(log1p(pending) − pendingLogMean) )
 *
 *   - pGood comes from v4 and carries the "does this settle to anything
 *     worthwhile at all" probability (incl. its de-confounded author/whale
 *     terms). The exp(·) term is the CONDITIONAL efficiency.
 *   - voterMu: per-voter mean log-efficiency. Efficiency scales with the
 *     voter's own SP (prod: 0.17 vs 1.45 sp/vp across voters), so all terms
 *     are voter-centered and v5 only scores voters with enough own labels.
 *   - authorEffect: Empirical-Bayes-shrunk mean residual per (voter, author):
 *     n·x̄ / (n + EB_K). Unknown author → 0 (falls back to global terms).
 *   - spline(delay): piecewise-constant bins over vote delay — captures the
 *     sqrt-curve/auction mechanics plus crowding, without assuming a shape.
 *   - pending term: pool size at vote time — the second-strongest efficiency
 *     predictor. NOTE this deliberately DIFFERS from v4's pool-neutrality:
 *     v4's target (post quality) must not reward small pools; v5's target
 *     (our efficiency) mechanically depends on how much curation weight is
 *     already in the pool. Both are correct for their respective targets.
 *
 * Decision rule: wouldAct ⟺ EV ≥ threshold, where threshold is the voter's
 * MEDIAN realized cf-efficiency (zeros included) — "better than the median
 * opportunity we actually saw". Hard skips mirror v4 (expired payout window,
 * category "ignorieren"); user intent otherwise stays in the planner.
 *
 * v5 is shadow-only: it never broadcasts, and per ADR-006 it writes NO new
 * columns — it lands exclusively as model 'v5' rows in vb_model_predictions.
 * Calibration is fitted from cf labels by jobs/v5Training.ts (startup + after
 * each daily resolver run) and activated via setActiveV5Calibration().
 */

export const V5_VERSION = "v5.0-ev";

// EB shrinkage strength: author effect gets weight n/(n+K) of its raw mean.
export const V5_EB_K = 5;

// Delay bins (minutes, upper bounds; last bin catches everything beyond).
// Chosen to straddle the auction window, the curation sweet spot, and staleness.
export const V5_DELAY_BIN_EDGES = [10, 30, 90, 240, 1440] as const;

export interface V5VoterCalibration {
  mu:            number;   // mean log-efficiency of this voter's positive labels
  n:             number;   // positive labels backing mu
  thresholdEff:  number;   // median realized efficiency (zeros included), sp/vp
}

export interface V5Calibration {
  version:         string;
  fittedAt:        string;                 // ISO
  sampleN:         number;                 // positive labels in the fit
  pendingSampleN:  number;                 // rows that carried a pending feature
  voters:          Record<string, V5VoterCalibration>;
  // Piecewise-constant delay effects on centered log-efficiency, one per bin
  // (V5_DELAY_BIN_EDGES.length + 1 entries).
  delayEffects:    number[];
  betaLogPending:  number;
  pendingLogMean:  number;                 // mean of log1p(pending) in the fit
  // EB-shrunk mean residual per `${voter}/${author}` (small map: real authors only).
  authorEffects:   Record<string, { n: number; effect: number }>;
}

export interface V5Params {
  voter:              string;
  author:             string;
  category:           string;
  ageMinutes:         number;
  remainingHours:     number;
  pendingPayoutSbd?:  number;   // live pool size; missing → neutral (mean) term
  v4PGood:            number;   // [0,1] from calcOpportunityScoreV4
  suggestedWeightBps: number;   // planner weight — scales EV into predicted SP
}

export interface V5Components {
  voterMu:       number;
  authorEffect:  number;
  authorN:       number;
  delayEffect:   number;
  delayBin:      number;
  pendingTerm:   number;
  pendingUsed:   boolean;   // false = feature missing, neutral term applied
  v4PGood:       number;
  effSpPerVp:    number;    // exp(log-efficiency), conditional on "good"
}

export interface V5Result {
  version:      string;
  evSpPerVp:    number;        // pGood × conditional efficiency
  predictedSp:  number;        // EV scaled to the suggested weight
  score:        number;        // 0–100 display: 50 at EV = threshold
  threshold:    number;        // voter's median realized efficiency (sp/vp)
  wouldAct:     boolean;
  hardSkip:     string | null;
  components:   V5Components;
}

export function delayBinIndex(ageMinutes: number): number {
  for (let i = 0; i < V5_DELAY_BIN_EDGES.length; i++) {
    if (ageMinutes < V5_DELAY_BIN_EDGES[i]) return i;
  }
  return V5_DELAY_BIN_EDGES.length;
}

/** EB shrinkage: raw mean pulled toward 0 by K pseudo-observations. */
export function ebShrink(meanResid: number, n: number, k: number = V5_EB_K): number {
  if (!(n > 0)) return 0;
  return meanResid * (n / (n + k));
}

/**
 * Score a candidate. Returns null when the voter has no fitted calibration —
 * v5 cannot produce a meaningful EV without the voter's own efficiency scale
 * (callers simply write no v5 row in that case).
 */
export function calcOpportunityScoreV5(
  params: V5Params,
  cal: V5Calibration,
): V5Result | null {
  const voterCal = cal.voters[params.voter];
  if (!voterCal) return null;

  // Hard skips — mechanical truth / explicit user intent, mirroring v4.
  let hardSkip: string | null = null;
  if (params.remainingHours <= 0)                 hardSkip = "Payout-Fenster abgelaufen";
  else if (String(params.category) === "ignorieren") hardSkip = "Kategorie ignorieren";

  const bin         = delayBinIndex(params.ageMinutes);
  const delayEffect = cal.delayEffects[bin] ?? 0;

  const authorKey    = `${params.voter}/${params.author}`;
  const authorStats  = cal.authorEffects[authorKey];
  const authorEffect = authorStats?.effect ?? 0;   // already EB-shrunk at fit time
  const authorN      = authorStats?.n ?? 0;

  const pendingUsed = params.pendingPayoutSbd != null && params.pendingPayoutSbd >= 0;
  const pendingTerm = pendingUsed
    ? cal.betaLogPending * (Math.log1p(params.pendingPayoutSbd!) - cal.pendingLogMean)
    : 0;   // missing feature → neutral (mean pending), not a penalty

  const logEff    = voterCal.mu + authorEffect + delayEffect + pendingTerm;
  const effSpPerVp = Math.exp(logEff);
  const pGood     = clamp01(params.v4PGood);
  const evSpPerVp = pGood * effSpPerVp;

  const threshold = voterCal.thresholdEff;
  const wouldAct  = hardSkip == null && evSpPerVp >= threshold;

  // Display score: saturating map with 50 exactly at the decision threshold.
  const score = threshold > 0
    ? Math.round(100 * evSpPerVp / (evSpPerVp + threshold))
    : (evSpPerVp > 0 ? 100 : 0);

  return {
    version:     V5_VERSION,
    evSpPerVp:   round6(evSpPerVp),
    predictedSp: round6(evSpPerVp * (params.suggestedWeightBps / 10_000)),
    score,
    threshold:   round6(threshold),
    wouldAct,
    hardSkip,
    components: {
      voterMu:      round6(voterCal.mu),
      authorEffect: round6(authorEffect),
      authorN,
      delayEffect:  round6(delayEffect),
      delayBin:     bin,
      pendingTerm:  round6(pendingTerm),
      pendingUsed,
      v4PGood:      round6(pGood),
      effSpPerVp:   round6(effSpPerVp),
    },
  };
}

// ── Active calibration (set by jobs/v5Training.ts) ────────────────────────────
// v5 has no hand-tuned prior weights: with no fit, v5 simply does not score.
// Prod holds ~18k cf labels, so the first startup fit activates it immediately.

let _active: V5Calibration | null = null;

export function setActiveV5Calibration(cal: V5Calibration | null): void { _active = cal; }
export function getActiveV5Calibration(): V5Calibration | null { return _active; }

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const round6  = (x: number) => { const r = Math.round(x * 1e6) / 1e6; return r === 0 ? 0 : r; };
