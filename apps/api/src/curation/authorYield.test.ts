import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decayWeight, winsorize, shrinkAuthorYield, yieldMultiplier,
  decayedGlobalStats, buildYieldModel, type YieldObservation, type YieldConfig,
} from "./authorYield.js";

const CFG: YieldConfig = {
  halfLifeDays:          60,
  priorStrengthK:        8,
  minEffectiveN:         3,
  minGlobalObservations: 10,
  multiplierFloor:       0.4,
  multiplierCeil:        1.3,
  winsorMultiple:        5,
};

function obs(yieldSp: number, ageDays = 0): YieldObservation {
  return { yieldSpPerFullVote: yieldSp, ageDays };
}

// ── decay ─────────────────────────────────────────────────────────────────────

test("decay: fresh observation counts fully, one half-life halves it", () => {
  assert.equal(decayWeight(0, 60), 1);
  assert.ok(Math.abs(decayWeight(60, 60) - 0.5) < 1e-12);
  assert.ok(Math.abs(decayWeight(120, 60) - 0.25) < 1e-12);
});

test("decay: non-positive half-life degrades to no decay", () => {
  assert.equal(decayWeight(500, 0), 1);
});

// ── shrinkage / confidence ────────────────────────────────────────────────────

test("shrinkage: no observations → posterior equals the global mean", () => {
  const s = shrinkAuthorYield([], 0.15, 0.01, CFG);
  assert.equal(s.postMean, 0.15);
  assert.equal(s.confidence, 0);
});

test("shrinkage: few lucky votes are pulled hard toward the global mean", () => {
  // 2 fresh votes at 0.60 vs global 0.15, k=8: posterior = (2·0.6 + 8·0.15)/10 = 0.24
  const s = shrinkAuthorYield([obs(0.6), obs(0.6)], 0.15, 0.01, CFG);
  assert.ok(Math.abs(s.postMean - 0.24) < 1e-12);
  assert.ok(s.confidence < 0.25, `confidence ${s.confidence} should stay low at n_eff=2`);
});

test("shrinkage: large fresh sample dominates the prior", () => {
  const many = Array.from({ length: 80 }, () => obs(0.3));
  const s = shrinkAuthorYield(many, 0.15, 0.01, CFG);
  assert.ok(s.postMean > 0.28, `postMean ${s.postMean} should approach 0.3`);
  assert.ok(s.confidence > 0.9);
});

test("shrinkage: old evidence decays into a weaker posterior than fresh evidence", () => {
  const fresh = shrinkAuthorYield([obs(0.6, 0), obs(0.6, 0)], 0.15, 0.01, CFG);
  const stale = shrinkAuthorYield([obs(0.6, 240), obs(0.6, 240)], 0.15, 0.01, CFG);
  assert.ok(stale.postMean < fresh.postMean, "4 half-lives old → much closer to global mean");
  assert.ok(stale.nEff < 0.2);
});

test("shrinkage: posterior variance falls with effective sample size", () => {
  const few  = shrinkAuthorYield([obs(0.2)], 0.15, 0.01, CFG);
  const many = shrinkAuthorYield(Array.from({ length: 40 }, () => obs(0.2)), 0.15, 0.01, CFG);
  assert.ok(many.postVar < few.postVar, "Thompson-ready variance must shrink with data");
});

// ── multiplier ────────────────────────────────────────────────────────────────

test("multiplier: thin effective sample stays neutral (exact legacy behavior)", () => {
  const s = shrinkAuthorYield([obs(0.9), obs(0.9)], 0.15, 0.01, CFG); // nEff=2 < minEffectiveN=3
  assert.equal(yieldMultiplier(s, 0.15, CFG), 1);
});

test("multiplier: clamped to exploration floor and ceiling", () => {
  const low  = shrinkAuthorYield(Array.from({ length: 50 }, () => obs(0.01)), 0.15, 0.01, CFG);
  const high = shrinkAuthorYield(Array.from({ length: 50 }, () => obs(0.9)),  0.15, 0.01, CFG);
  assert.equal(yieldMultiplier(low, 0.15, CFG), CFG.multiplierFloor);
  assert.equal(yieldMultiplier(high, 0.15, CFG), CFG.multiplierCeil);
});

test("multiplier: average author lands near 1", () => {
  const s = shrinkAuthorYield(Array.from({ length: 20 }, () => obs(0.15)), 0.15, 0.01, CFG);
  assert.ok(Math.abs(yieldMultiplier(s, 0.15, CFG) - 1) < 1e-9);
});

test("multiplier: degenerate global mean stays neutral", () => {
  const s = shrinkAuthorYield([obs(0.2), obs(0.2), obs(0.2), obs(0.2)], 0, 0, CFG);
  assert.equal(yieldMultiplier(s, 0, CFG), 1);
});

// ── model assembly ────────────────────────────────────────────────────────────

test("model: below minGlobalObservations no model is built (all neutral)", () => {
  const byAuthor = new Map([["a", [obs(0.2), obs(0.3)]]]);
  assert.equal(buildYieldModel(byAuthor, CFG), null);
});

test("model: winsorization caps a single lottery vote", () => {
  // 19 normal votes at 0.1 and one absurd 100 SP outlier
  const byAuthor = new Map<string, YieldObservation[]>([
    ["steady", Array.from({ length: 19 }, () => obs(0.1))],
    ["lucky",  [obs(100)]],
  ]);
  const model = buildYieldModel(byAuthor, CFG)!;
  assert.ok(model !== null);
  // Without winsorization the global mean would exceed 5; capped it stays sane.
  assert.ok(model.globalMean < 1, `globalMean ${model.globalMean} should be tamed by winsorization`);
  // The outlier author has nEff=1 < minEffectiveN → neutral multiplier anyway.
  assert.equal(model.authors.get("lucky")!.multiplier, 1);
});

test("model: strong author gets >1, weak author bounded by the floor", () => {
  const byAuthor = new Map<string, YieldObservation[]>([
    ["strong", Array.from({ length: 30 }, () => obs(0.3))],
    ["weak",   Array.from({ length: 30 }, () => obs(0.05))],
    ["mid",    Array.from({ length: 30 }, () => obs(0.15))],
  ]);
  const model = buildYieldModel(byAuthor, CFG)!;
  const strong = model.authors.get("strong")!;
  const weak   = model.authors.get("weak")!;
  assert.ok(strong.multiplier > 1, `strong multiplier ${strong.multiplier}`);
  assert.ok(weak.multiplier >= CFG.multiplierFloor, "exploration floor holds");
  assert.ok(weak.multiplier < 1, `weak multiplier ${weak.multiplier}`);
  assert.ok(strong.multiplier <= CFG.multiplierCeil);
});

test("model: decayedGlobalStats matches hand computation", () => {
  const stats = decayedGlobalStats([obs(0.1, 0), obs(0.3, 0)], 60);
  assert.ok(Math.abs(stats.mean - 0.2) < 1e-12);
  assert.ok(Math.abs(stats.variance - 0.01) < 1e-12);
  assert.equal(stats.nEff, 2);
});

test("winsorize: no cap when cap is non-positive", () => {
  assert.equal(winsorize(7, 0), 7);
  assert.equal(winsorize(7, 5), 5);
});
