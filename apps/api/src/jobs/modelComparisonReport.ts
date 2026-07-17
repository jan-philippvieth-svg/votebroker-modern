/**
 * Weekly Model Comparison Report (v5-Plan Phase 3)
 * ================================================
 * Compares the shadow models (v3 / v4 / v5) on the counterfactual efficiency
 * target from Phase 1: eff = cf_curation_sp / (weight × VP factor), i.e.
 * realized curation SP per full-weight, full-VP vote — the same label v5 is
 * trained on (jobs/v5Training.ts). All metrics are computed per voter and both
 * all-time and over a recent run window, because efficiency scales with the
 * voter's own SP and pooling voters would let the biggest account dominate.
 *
 * Per model (on its own labeled verdict rows):
 *   - rankCorr: Spearman rank correlation between the model's score and the
 *     realized efficiency (zeros included). "Does the score order candidates?"
 *   - maeEff:   MAE between predicted efficiency and realized efficiency —
 *     only for models that emit predicted_sp (currently v5). v3/v4 predict no
 *     SP, so their MAE is null by design, not missing data.
 *   - policy:   selection rate + mean/total realized efficiency of the rows
 *     the model would vote vs. those it would skip.
 *
 * Matched comparison (rows where EVERY listed model has a verdict):
 *   - budget-matched top-K yield: each model "spends" the same budget of
 *     K votes (K = smallest would-vote count among the models, capped at the
 *     cohort) on its highest-scored rows; reported mean/total efficiency,
 *     next to an oracle (best possible top-K by actual efficiency).
 *
 * Persistence: one row per report date in vb_model_reports (upsert — rerunning
 * the same day overwrites). Scheduled weekly on Monday 06:30 UTC, i.e. after
 * the daily shadow resolver (06:00 UTC) has settled new labels and refitted
 * v5. On startup a catch-up run fires when the newest report is older than
 * REPORT_INTERVAL_DAYS. Pure SQL + math — no chain calls, non-fatal wiring.
 */

import { getDb } from "../db/index.js";

const REPORT_MODELS        = ["v3", "v4", "v5"] as const;
const REPORT_INTERVAL_DAYS = 7;
const RECENT_WINDOW_DAYS   = 28;   // "recent" scope: runs from the last 4 weeks
const RUN_DAY_UTC          = 1;    // Monday
const RUN_HOUR_UTC         = 6;
const RUN_MINUTE_UTC       = 30;
const STARTUP_DELAY_MS     = 90_000;   // let startup backfill/fit settle first

// Below this many labeled rows a per-voter/per-model metric block is noise.
export const MIN_METRIC_SAMPLE = 30;

export interface ModelPolicyMetrics {
  n:               number;        // labeled rows with a verdict from this model
  wouldVoteN:      number;
  selectionRate:   number;        // wouldVoteN / n
  rankCorr:        number | null; // Spearman(score, eff); null below MIN_METRIC_SAMPLE
  maeEff:          number | null; // mean |predictedEff − eff|; null if model has no predicted_sp
  maeN:            number;        // rows backing maeEff
  meanEffSelected: number | null; // mean realized eff of would-vote rows
  meanEffSkipped:  number | null;
  totalEffSelected: number;       // sum of eff over would-vote rows ("yield" at equal weight/VP)
}

export interface MatchedTopK {
  model:    string;
  meanEff:  number;
  totalEff: number;
}

export interface MatchedComparison {
  models:  string[];   // models present on every row of the cohort
  n:       number;     // matched labeled rows
  budgetK: number;     // shared vote budget for the top-K simulation
  topK:    MatchedTopK[];
  oracle:  { meanEff: number; totalEff: number };
}

export interface VoterScope {
  models:  Partial<Record<string, ModelPolicyMetrics>>;
  matched: MatchedComparison | null;
}

export interface ModelComparisonReport {
  version:          1;
  generatedAt:      string;
  recentWindowDays: number;
  labeledRows:      number;   // all labeled (voter × decision) rows seen
  voters:           Record<string, { allTime: VoterScope; recent: VoterScope }>;
}

interface DbLike {
  prepare(sql: string): {
    all(...p: unknown[]): unknown[];
    get(...p: unknown[]): unknown;
    run(...p: unknown[]): unknown;
  };
}

interface LabeledPrediction {
  decisionId: string;
  voter:      string;
  runAt:      string;
  eff:        number;
  model:      string;
  wouldVote:  boolean;
  score:      number | null;
  predEff:    number | null;
}

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

const round6 = (x: number) => { const r = Math.round(x * 1e6) / 1e6; return r === 0 ? 0 : r; };

/** Average ranks (1-based), ties share the mean rank — standard Spearman prep. */
export function averageRanks(xs: number[]): number[] {
  const idx = xs.map((_, i) => i).sort((a, b) => xs[a] - xs[b]);
  const ranks = new Array<number>(xs.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && xs[idx[j + 1]] === xs[idx[i]]) j++;
    const shared = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k]] = shared;
    i = j + 1;
  }
  return ranks;
}

/** Spearman rank correlation (Pearson on average ranks). Null when degenerate. */
export function spearman(xs: number[], ys: number[]): number | null {
  if (xs.length !== ys.length || xs.length < 2) return null;
  const rx = averageRanks(xs);
  const ry = averageRanks(ys);
  const mx = mean(rx), my = mean(ry);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < rx.length; i++) {
    const dx = rx[i] - mx, dy = ry[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;   // constant input (e.g. one shared score)
  return sxy / Math.sqrt(sxx * syy);
}

function policyMetrics(rows: LabeledPrediction[]): ModelPolicyMetrics {
  const selected = rows.filter(r => r.wouldVote);
  const skipped  = rows.filter(r => !r.wouldVote);

  const scored = rows.filter(r => r.score != null);
  const rankCorr = scored.length >= MIN_METRIC_SAMPLE
    ? spearman(scored.map(r => r.score!), scored.map(r => r.eff))
    : null;

  const maeRows = rows.filter(r => r.predEff != null);
  const maeEff = maeRows.length >= MIN_METRIC_SAMPLE
    ? mean(maeRows.map(r => Math.abs(r.predEff! - r.eff)))
    : null;

  return {
    n:                rows.length,
    wouldVoteN:       selected.length,
    selectionRate:    round6(selected.length / rows.length),
    rankCorr:         rankCorr != null ? round6(rankCorr) : null,
    maeEff:           maeEff   != null ? round6(maeEff)   : null,
    maeN:             maeRows.length,
    meanEffSelected:  selected.length ? round6(mean(selected.map(r => r.eff))) : null,
    meanEffSkipped:   skipped.length  ? round6(mean(skipped.map(r => r.eff)))  : null,
    totalEffSelected: round6(selected.reduce((s, r) => s + r.eff, 0)),
  };
}

function matchedComparison(byModel: Map<string, LabeledPrediction[]>): MatchedComparison | null {
  const models = REPORT_MODELS.filter(m => (byModel.get(m)?.length ?? 0) > 0);
  if (models.length < 2) return null;

  // Cohort: decision ids covered by every model in play.
  const maps = models.map(m => {
    const map = new Map<string, LabeledPrediction>();
    for (const r of byModel.get(m)!) map.set(r.decisionId, r);
    return map;
  });
  const cohortIds = [...maps[0].keys()].filter(id => maps.every(m => m.has(id)));
  if (cohortIds.length < MIN_METRIC_SAMPLE) return null;

  // Shared budget: the tightest selector sets K — every model gets the same
  // number of votes to spend, so total yield is comparable.
  const budgetK = Math.min(
    ...models.map((_, mi) => cohortIds.filter(id => maps[mi].get(id)!.wouldVote).length),
  );
  if (budgetK === 0) return null;

  const topK: MatchedTopK[] = models.map((model, mi) => {
    const picked = cohortIds
      .map(id => maps[mi].get(id)!)
      .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
      .slice(0, budgetK);
    const effs = picked.map(r => r.eff);
    return { model, meanEff: round6(mean(effs)), totalEff: round6(effs.reduce((s, x) => s + x, 0)) };
  });

  const oracleEffs = cohortIds
    .map(id => maps[0].get(id)!.eff)
    .sort((a, b) => b - a)
    .slice(0, budgetK);

  return {
    models: [...models],
    n:       cohortIds.length,
    budgetK,
    topK,
    oracle: {
      meanEff:  round6(mean(oracleEffs)),
      totalEff: round6(oracleEffs.reduce((s, x) => s + x, 0)),
    },
  };
}

function buildScope(rows: LabeledPrediction[]): VoterScope {
  const byModel = new Map<string, LabeledPrediction[]>();
  for (const r of rows) {
    const list = byModel.get(r.model);
    if (list) list.push(r); else byModel.set(r.model, [r]);
  }
  const models: Partial<Record<string, ModelPolicyMetrics>> = {};
  for (const m of REPORT_MODELS) {
    const list = byModel.get(m);
    if (list?.length) models[m] = policyMetrics(list);
  }
  return { models, matched: matchedComparison(byModel) };
}

export function buildModelComparisonReport(db: DbLike, now: Date = new Date()): ModelComparisonReport {
  const raw = db.prepare(`
    SELECT r.id                   AS decisionId,
           r.username             AS voter,
           r.run_at               AS runAt,
           r.cf_curation_sp       AS cf,
           r.suggested_weight_bps AS wbps,
           r.vp_bps_at_run        AS vp,
           p.model                AS model,
           p.would_vote           AS wouldVote,
           p.score                AS score,
           p.predicted_sp         AS predictedSp
    FROM vb_copilot_shadow_runs r
    JOIN vb_model_predictions p
      ON p.decision_id = r.id AND p.context_kind = 'decision'
    WHERE r.cf_curation_sp IS NOT NULL
      AND r.suggested_weight_bps > 0
      AND p.model IN (${REPORT_MODELS.map(() => "?").join(",")})
  `).all(...REPORT_MODELS) as Array<{
    decisionId: string; voter: string; runAt: string; cf: number;
    wbps: number; vp: number | null; model: string;
    wouldVote: number | null; score: number | null; predictedSp: number | null;
  }>;

  const rows: LabeledPrediction[] = [];
  for (const r of raw) {
    if (!(r.cf >= 0)) continue;
    const weightFactor = r.wbps / 10_000;
    const vpFactor     = r.vp != null && r.vp > 0 ? r.vp / 10_000 : 1;
    rows.push({
      decisionId: r.decisionId,
      voter:      r.voter,
      runAt:      r.runAt,
      eff:        r.cf / (weightFactor * vpFactor),
      model:      r.model,
      wouldVote:  r.wouldVote === 1,
      score:      r.score,
      // predicted_sp is EV × weight at full VP (v5) → back to efficiency space.
      predEff:    r.predictedSp != null ? r.predictedSp / weightFactor : null,
    });
  }

  const recentCutoff = new Date(now.getTime() - RECENT_WINDOW_DAYS * 86_400_000).toISOString();

  const byVoter = new Map<string, LabeledPrediction[]>();
  for (const r of rows) {
    const list = byVoter.get(r.voter);
    if (list) list.push(r); else byVoter.set(r.voter, [r]);
  }

  const voters: ModelComparisonReport["voters"] = {};
  for (const [voter, list] of byVoter) {
    voters[voter] = {
      allTime: buildScope(list),
      recent:  buildScope(list.filter(r => r.runAt >= recentCutoff)),
    };
  }

  return {
    version:          1,
    generatedAt:      now.toISOString(),
    recentWindowDays: RECENT_WINDOW_DAYS,
    labeledRows:      rows.length,
    voters,
  };
}

// ── Persistence + scheduling ────────────────────────────────────────────────────

export function runModelComparisonReport(log: typeof console = console): ModelComparisonReport {
  const db  = getDb();
  const rep = buildModelComparisonReport(db);
  const dateStr = rep.generatedAt.slice(0, 10);
  db.prepare(`
    INSERT INTO vb_model_reports (report_date, generated_at, report_json)
    VALUES (?, ?, ?)
    ON CONFLICT(report_date) DO UPDATE SET
      generated_at = excluded.generated_at,
      report_json  = excluded.report_json
  `).run(dateStr, rep.generatedAt, JSON.stringify(rep));

  const parts = Object.entries(rep.voters).map(([v, s]) => {
    const models = Object.entries(s.allTime.models)
      .map(([m, mm]) => `${m}(n=${mm!.n}, ρ=${mm!.rankCorr ?? "–"})`)
      .join(" ");
    return `${v}: ${models}`;
  });
  log.info(`[ModelReport] ${dateStr} — labeled=${rep.labeledRows}; ${parts.join(" | ") || "no labeled predictions yet"}`);
  return rep;
}

function msUntilNextRun(now: Date): number {
  const next = new Date(now);
  next.setUTCHours(RUN_HOUR_UTC, RUN_MINUTE_UTC, 0, 0);
  const dayDelta = (RUN_DAY_UTC - next.getUTCDay() + 7) % 7;
  next.setUTCDate(next.getUTCDate() + dayDelta);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 7);
  return next.getTime() - now.getTime();
}

let _timer: ReturnType<typeof setTimeout> | null = null;

export function startModelComparisonReport(log: typeof console = console): void {
  const scheduleNext = () => {
    const delay = msUntilNextRun(new Date());
    log.info(`[ModelReport] Next weekly run in ${Math.round(delay / 3_600_000)} h`);
    _timer = setTimeout(() => {
      try { runModelComparisonReport(log); }
      catch (err) { log.warn("[ModelReport] weekly run failed:", err); }
      scheduleNext();
    }, delay);
    if (typeof _timer.unref === "function") _timer.unref();
  };

  // Startup catch-up: fire once when the newest report is older than the interval.
  setTimeout(() => {
    try {
      const last = getDb().prepare(
        "SELECT MAX(report_date) AS d FROM vb_model_reports",
      ).get() as { d: string | null };
      const staleBefore = new Date(Date.now() - REPORT_INTERVAL_DAYS * 86_400_000)
        .toISOString().slice(0, 10);
      if (!last?.d || last.d < staleBefore) runModelComparisonReport(log);
    } catch (err) {
      log.warn("[ModelReport] startup catch-up failed:", err);
    }
  }, STARTUP_DELAY_MS).unref?.();

  scheduleNext();
}
