/**
 * v5 Training Job
 * ===============
 * Fits the v5 "Expected Curation Value" calibration (see chain/opportunityScoreV5.ts)
 * from the counterfactual labels Phase 1 wrote into vb_copilot_shadow_runs
 * (cf_curation_sp — shadowOutcomeResolverJob.ts). Runs at startup and after each
 * daily resolver run; on success it activates the fit via setActiveV5Calibration.
 *
 * Unlike v4Calibration (suggestion-only, human promotes), this fit DOES go live —
 * v5 ships no hand-tuned priors, so without a fit it simply does not score. That
 * is safe because v5 is shadow-only (never broadcasts, writes only model rows).
 *
 * Label: efficiency = cf_curation_sp / (weight × VP factor) — realized curation SP
 * per full-weight, full-VP vote ("sp/vp"). The scorer's predictedSp scales EV by
 * the suggested weight only (nominal at full VP), which is consistent for ranking.
 *
 * Fit is sequential (matches the scorer's additive log-model, keeps each term
 * interpretable):
 *   1. voterMu / thresholdEff per voter (positives-only mean log-eff; median eff
 *      including zeros). Voters below V5_MIN_VOTER_SAMPLE positives are dropped —
 *      v5 will not score them.
 *   2. delayEffects: mean voter-centered residual per delay bin (thin bins → 0).
 *   3. betaLogPending: OLS slope of the remaining residual on log1p(pending),
 *      over rows that carried the pending feature.
 *   4. authorEffects: Empirical-Bayes-shrunk mean of the final residual per
 *      (voter, author) — ebShrink with V5_EB_K.
 */

import {
  V5_DELAY_BIN_EDGES, V5_VERSION, delayBinIndex, ebShrink,
  getActiveV5Calibration, setActiveV5Calibration,
  type V5Calibration, type V5VoterCalibration,
} from "../chain/opportunityScoreV5.js";
import { getDb } from "../db/index.js";

// Below this many positive labels (across calibratable voters) a fit is noise.
export const V5_MIN_FIT_SAMPLE = 300;

// A voter needs this many positive labels of their own — voterMu anchors every
// other term, so a thin per-voter mean would poison the whole model for them.
export const V5_MIN_VOTER_SAMPLE = 50;

// Delay bins with fewer positives than this keep a neutral (0) effect.
const MIN_BIN_N = 20;

// Minimum rows carrying the pending feature before the slope is trusted.
const MIN_PENDING_N = 100;

// Guard rail: |beta| beyond this is a degenerate fit, not a real pool effect.
const BETA_CLAMP = 2;

export type V5FitResult =
  | { ok: true;  cal: V5Calibration }
  | { ok: false; sampleN: number; reason: "no_calibratable_voter" | "insufficient_labels" };

interface DbLike {
  prepare(sql: string): { all(...p: unknown[]): unknown[] };
}

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const round6 = (x: number) => { const r = Math.round(x * 1e6) / 1e6; return r === 0 ? 0 : r; };

export function fitV5Calibration(db: DbLike, now: Date = new Date()): V5FitResult {
  const raw = db.prepare(`
    SELECT username             AS voter,
           author               AS author,
           cf_curation_sp       AS cf,
           suggested_weight_bps AS wbps,
           vp_bps_at_run        AS vp,
           CAST(json_extract(signals_json, '$.ageMinutes')       AS REAL) AS ageMin,
           CAST(json_extract(signals_json, '$.pendingPayoutSbd') AS REAL) AS pending
    FROM vb_copilot_shadow_runs
    WHERE cf_curation_sp IS NOT NULL
      AND suggested_weight_bps > 0
      AND author IS NOT NULL
  `).all() as Array<{
    voter: string; author: string; cf: number; wbps: number;
    vp: number | null; ageMin: number | null; pending: number | null;
  }>;

  interface Ob {
    voter: string; author: string; eff: number;
    ageMin: number | null; pending: number | null;
    r: number;   // running residual through the sequential fit (positives only)
  }
  const obs: Ob[] = [];
  for (const row of raw) {
    if (!(row.cf >= 0)) continue;
    const vpFactor = row.vp != null && row.vp > 0 ? row.vp / 10_000 : 1;
    const eff = row.cf / ((row.wbps / 10_000) * vpFactor);
    obs.push({
      voter:   row.voter,
      author:  row.author,
      eff,
      ageMin:  row.ageMin != null && Number.isFinite(row.ageMin) && row.ageMin >= 0 ? row.ageMin : null,
      pending: row.pending != null && Number.isFinite(row.pending) && row.pending >= 0 ? row.pending : null,
      r: 0,
    });
  }

  // ── 1. Per-voter scale: mu over positives, threshold over ALL labels ─────────
  const byVoter = new Map<string, Ob[]>();
  for (const o of obs) {
    const list = byVoter.get(o.voter);
    if (list) list.push(o); else byVoter.set(o.voter, [o]);
  }

  const voters: Record<string, V5VoterCalibration> = {};
  const muRaw  = new Map<string, number>();   // unrounded, for fit precision
  let totalPositives = 0;
  for (const [voter, list] of byVoter) {
    const pos = list.filter(o => o.eff > 0);
    totalPositives += pos.length;
    if (pos.length < V5_MIN_VOTER_SAMPLE) continue;
    const mu = mean(pos.map(o => Math.log(o.eff)));
    muRaw.set(voter, mu);
    voters[voter] = {
      mu:           round6(mu),
      n:            pos.length,
      thresholdEff: round6(median(list.map(o => o.eff))),
    };
  }

  if (muRaw.size === 0) return { ok: false, sampleN: totalPositives, reason: "no_calibratable_voter" };

  const work: Ob[] = [];
  for (const o of obs) {
    const mu = muRaw.get(o.voter);
    if (mu == null || !(o.eff > 0)) continue;
    o.r = Math.log(o.eff) - mu;
    work.push(o);
  }
  if (work.length < V5_MIN_FIT_SAMPLE) {
    return { ok: false, sampleN: work.length, reason: "insufficient_labels" };
  }

  // ── 2. Delay spline: piecewise-constant bin means of the centered residual ───
  const nBins = V5_DELAY_BIN_EDGES.length + 1;
  const binSum = new Array<number>(nBins).fill(0);
  const binN   = new Array<number>(nBins).fill(0);
  for (const w of work) {
    if (w.ageMin == null) continue;
    const b = delayBinIndex(w.ageMin);
    binSum[b] += w.r;
    binN[b]++;
  }
  const delayEffects = binSum.map((s, i) => (binN[i] >= MIN_BIN_N ? round6(s / binN[i]) : 0));
  for (const w of work) {
    if (w.ageMin != null) w.r -= delayEffects[delayBinIndex(w.ageMin)];
  }

  // ── 3. Pending slope: OLS of the residual on log1p(pending) ──────────────────
  const pendRows = work.filter(w => w.pending != null);
  let betaLogPending = 0;
  let pendingLogMean = 0;
  if (pendRows.length >= MIN_PENDING_N) {
    const xs = pendRows.map(w => Math.log1p(w.pending!));
    pendingLogMean = mean(xs);
    let sxx = 0, sxy = 0;
    for (let i = 0; i < pendRows.length; i++) {
      const dx = xs[i] - pendingLogMean;
      sxx += dx * dx;
      sxy += dx * pendRows[i].r;
    }
    if (sxx > 0) {
      betaLogPending = Math.max(-BETA_CLAMP, Math.min(BETA_CLAMP, sxy / sxx));
      for (let i = 0; i < pendRows.length; i++) {
        pendRows[i].r -= betaLogPending * (xs[i] - pendingLogMean);
      }
    }
  }

  // ── 4. Author effects: EB-shrunk mean of the final residual ──────────────────
  const byAuthor = new Map<string, { sum: number; n: number }>();
  for (const w of work) {
    const key = `${w.voter}/${w.author}`;
    const a = byAuthor.get(key);
    if (a) { a.sum += w.r; a.n++; } else byAuthor.set(key, { sum: w.r, n: 1 });
  }
  const authorEffects: Record<string, { n: number; effect: number }> = {};
  for (const [key, a] of byAuthor) {
    authorEffects[key] = { n: a.n, effect: round6(ebShrink(a.sum / a.n, a.n)) };
  }

  return {
    ok: true,
    cal: {
      version:        V5_VERSION,
      fittedAt:       now.toISOString(),
      sampleN:        work.length,
      pendingSampleN: pendRows.length,
      voters,
      delayEffects,
      betaLogPending: round6(betaLogPending),
      pendingLogMean: round6(pendingLogMean),
      authorEffects,
    },
  };
}

/**
 * Fit from the live DB and activate on success. On an insufficient fit the
 * PREVIOUS calibration stays active — a transiently thin query must not
 * deactivate a working model. Callers wrap in try/catch (non-fatal everywhere).
 */
export function runV5Training(log: typeof console = console): void {
  const res = fitV5Calibration(getDb());
  if (!res.ok) {
    const state = getActiveV5Calibration() ? "keeping previous calibration" : "v5 stays inactive";
    log.info(`[V5Training] No fit — ${res.reason} (positives=${res.sampleN}); ${state}`);
    return;
  }
  setActiveV5Calibration(res.cal);
  const voterSummary = Object.entries(res.cal.voters)
    .map(([v, c]) => `${v}(n=${c.n}, thr=${c.thresholdEff.toFixed(4)} sp/vp)`)
    .join(", ");
  log.info(
    `[V5Training] Calibration active (${res.cal.version}) — positives=${res.cal.sampleN} ` +
    `(pending feature on ${res.cal.pendingSampleN}), voters: ${voterSummary}, ` +
    `betaLogPending=${res.cal.betaLogPending}, delayEffects=[${res.cal.delayEffects.join(", ")}], ` +
    `authorEffects=${Object.keys(res.cal.authorEffects).length}`
  );
}
