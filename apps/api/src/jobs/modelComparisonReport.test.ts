import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MIN_METRIC_SAMPLE, averageRanks, buildModelComparisonReport, spearman,
} from "./modelComparisonReport.js";

// ── rank helpers ────────────────────────────────────────────────────────────────

test("averageRanks: ties share the mean rank", () => {
  assert.deepEqual(averageRanks([10, 20, 30]), [1, 2, 3]);
  assert.deepEqual(averageRanks([5, 5, 9]), [1.5, 1.5, 3]);
  assert.deepEqual(averageRanks([0, 0, 0, 0]), [2.5, 2.5, 2.5, 2.5]);
});

test("spearman: perfect monotone → 1, inverted → −1, constant → null", () => {
  assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1);
  assert.equal(spearman([1, 2, 3, 4], [9, 7, 5, 3]), -1);
  assert.equal(spearman([1, 1, 1], [1, 2, 3]), null);
  assert.equal(spearman([1, 2], [1]), null);
});

// ── report on a synthetic DB ────────────────────────────────────────────────────
// Fixture: N labeled decisions for one voter, two models. v3's score is
// anti-correlated with the true efficiency, v5's is perfectly correlated and
// carries predicted_sp; each model "votes" its own top half. No v4 rows — the
// matched block must adapt to the models actually present.

interface Row { id: string; eff: number }

function fakeDb(n: number) {
  const rows: Row[] = [];
  for (let i = 0; i < n; i++) rows.push({ id: `d${i}`, eff: (i + 1) / 100 });

  // Half the budget each; v3 picks the WORST half (inverted score).
  const preds: Array<Record<string, unknown>> = [];
  for (const [i, r] of rows.entries()) {
    preds.push({
      decisionId: r.id, model: "v3",
      score: n - i, wouldVote: i < n / 2 ? 1 : 0, predictedSp: null,
    });
    preds.push({
      decisionId: r.id, model: "v5",
      score: i + 1, wouldVote: i >= n / 2 ? 1 : 0,
      // predicted_sp = predEff × weightFactor (wbps 5000 → 0.5); off by +0.01 eff
      predictedSp: (r.eff + 0.01) * 0.5,
    });
  }

  return {
    prepare(sql: string) {
      return {
        all: (..._p: unknown[]) => {
          assert.match(sql, /FROM vb_copilot_shadow_runs/);
          return preds.map(p => {
            const row = rows.find(r => r.id === p.decisionId)!;
            return {
              decisionId: row.id, voter: "carol", runAt: "2026-07-10T00:00:00Z",
              // cf = eff × weightFactor × vpFactor (wbps 5000, vp 8000)
              cf: row.eff * 0.5 * 0.8, wbps: 5000, vp: 8000,
              model: p.model, wouldVote: p.wouldVote,
              score: p.score, predictedSp: p.predictedSp,
            };
          });
        },
        get: () => undefined,
        run: () => undefined,
      };
    },
  };
}

test("report: efficiency is de-normalized from weight and VP", () => {
  const rep = buildModelComparisonReport(fakeDb(40) as never, new Date("2026-07-15T00:00:00Z"));
  const carol = rep.voters.carol.allTime;
  // v5 selects the top half (eff 0.21..0.40) → mean 0.305 in eff space.
  assert.ok(Math.abs((carol.models.v5!.meanEffSelected ?? 0) - 0.305) < 1e-9);
  assert.equal(rep.labeledRows, 80);
});

test("report: rank correlation separates a good ranker from an inverted one", () => {
  const rep = buildModelComparisonReport(fakeDb(40) as never, new Date("2026-07-15T00:00:00Z"));
  const carol = rep.voters.carol.allTime;
  assert.equal(carol.models.v5!.rankCorr, 1);
  assert.equal(carol.models.v3!.rankCorr, -1);
});

test("report: MAE only for the model that predicts SP, in efficiency space", () => {
  const rep = buildModelComparisonReport(fakeDb(40) as never, new Date("2026-07-15T00:00:00Z"));
  const carol = rep.voters.carol.allTime;
  assert.equal(carol.models.v3!.maeEff, null);
  assert.equal(carol.models.v3!.maeN, 0);
  // predEff = predicted_sp / weightFactor = eff + 0.01 exactly → MAE 0.01
  assert.ok(Math.abs((carol.models.v5!.maeEff ?? 0) - 0.01) < 1e-9);
  assert.equal(carol.models.v5!.maeN, 40);
});

test("report: matched top-K yield — equal budget, better ranker wins; oracle bounds", () => {
  const rep = buildModelComparisonReport(fakeDb(40) as never, new Date("2026-07-15T00:00:00Z"));
  const matched = rep.voters.carol.allTime.matched!;
  assert.deepEqual(matched.models, ["v3", "v5"]);
  assert.equal(matched.n, 40);
  assert.equal(matched.budgetK, 20);
  const v3 = matched.topK.find(t => t.model === "v3")!;
  const v5 = matched.topK.find(t => t.model === "v5")!;
  assert.ok(v5.totalEff > v3.totalEff);
  assert.ok(matched.oracle.totalEff >= v5.totalEff);
  // v5 ranks perfectly → its top-K IS the oracle set.
  assert.equal(v5.totalEff, matched.oracle.totalEff);
});

test("report: recent scope filters by run_at, thin cohorts yield no matched block", () => {
  const rep = buildModelComparisonReport(fakeDb(40) as never, new Date("2026-09-15T00:00:00Z"));
  const recent = rep.voters.carol.recent;
  assert.deepEqual(recent.models, {});
  assert.equal(recent.matched, null);
});

test("report: below MIN_METRIC_SAMPLE no correlation is reported", () => {
  const n = MIN_METRIC_SAMPLE - 2;
  const rep = buildModelComparisonReport(fakeDb(n) as never, new Date("2026-07-15T00:00:00Z"));
  const carol = rep.voters.carol.allTime;
  assert.equal(carol.models.v3!.rankCorr, null);
  assert.equal(carol.models.v3!.n, n);
  assert.equal(carol.matched, null);
});
