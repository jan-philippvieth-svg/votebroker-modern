import { test } from "node:test";
import assert from "node:assert/strict";
import { pickV5Logged } from "./copilotShadowJob.js";
import type { V5Result } from "../chain/opportunityScoreV5.js";

// Minimal V5Result — pickV5Logged only reads evSpPerVp/score, the rest rides along
// untouched so the test also proves the logged verdict is passed through as-is.
function v5(evSpPerVp: number, score: number, wouldAct = true): V5Result {
  return {
    version: "v5.0-ev", evSpPerVp, predictedSp: evSpPerVp * 0.5, score,
    threshold: 0.2, wouldAct, hardSkip: null,
    components: {} as V5Result["components"],
  };
}

test("v5 rank: verdict belongs to the logged candidate, not to v5's own top pick", () => {
  const scored = [
    { permlink: "logged", v5: v5(0.10, 33, false) },   // v3's pick — v5 would skip it
    { permlink: "better", v5: v5(0.90, 82, true)  },   // v5's own favourite
  ];
  const out = pickV5Logged(scored, "logged");

  assert.ok(out);
  // The row the resolver labels is "logged" — its verdict must survive ranking.
  assert.equal(out.result.evSpPerVp, 0.10);
  assert.equal(out.result.wouldAct, false);
  // …while v5's divergent pick is recorded alongside it.
  assert.equal(out.independentBest.permlink, "better");
  assert.equal(out.independentBest.evSpPerVp, 0.90);
  assert.equal(out.independentBest.score, 82);
  assert.equal(out.independentBest.diverges, true);
});

test("v5 rank: agreement with v3's pick is not flagged as divergence", () => {
  const out = pickV5Logged([
    { permlink: "logged", v5: v5(0.90, 82) },
    { permlink: "other",  v5: v5(0.10, 33) },
  ], "logged");

  assert.ok(out);
  assert.equal(out.independentBest.permlink, "logged");
  assert.equal(out.independentBest.diverges, false);
});

test("v5 rank: single candidate ranks against itself without diverging", () => {
  const out = pickV5Logged([{ permlink: "only", v5: v5(0.42, 60) }], "only");

  assert.ok(out);
  assert.equal(out.result.evSpPerVp, 0.42);
  assert.equal(out.independentBest.permlink, "only");
  assert.equal(out.independentBest.diverges, false);
});

test("v5 rank: no score for the logged candidate → no v5 row, even if others scored", () => {
  // Happens when v5 skips the logged candidate but scored a sibling. Writing the
  // sibling's verdict onto this row would label the wrong post.
  const out = pickV5Logged([{ permlink: "sibling", v5: v5(0.90, 82) }], "logged");
  assert.equal(out, null);
});

test("v5 rank: empty candidate set yields no v5 row", () => {
  assert.equal(pickV5Logged([], "logged"), null);
});

test("v5 rank: ties keep the first-ranked candidate, deterministic across runs", () => {
  const scored = [
    { permlink: "a", v5: v5(0.50, 70) },
    { permlink: "b", v5: v5(0.50, 70) },
  ];
  assert.equal(pickV5Logged(scored, "a")!.independentBest.permlink, "a");
  assert.equal(pickV5Logged(scored, "b")!.independentBest.permlink, "a");
});
