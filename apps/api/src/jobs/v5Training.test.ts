import { test } from "node:test";
import assert from "node:assert/strict";
import { fitV5Calibration, V5_MIN_FIT_SAMPLE, V5_MIN_VOTER_SAMPLE } from "./v5Training.js";

// Fake DB: fitV5Calibration issues exactly one SELECT — return canned rows.
interface Row {
  voter: string; author: string; cf: number; wbps: number;
  vp: number | null; ageMin: number | null; pending: number | null;
}
const fakeDb = (rows: Row[]) => ({ prepare: () => ({ all: () => rows }) });

// wbps 10000 + vp 10000 → efficiency label equals cf directly.
const row = (partial: Partial<Row> & { cf: number }): Row => ({
  voter: "carol", author: "alice", wbps: 10_000, vp: 10_000,
  ageMin: 15, pending: null, ...partial,
});

test("insufficient data: thin voter → no_calibratable_voter", () => {
  const rows = Array.from({ length: V5_MIN_VOTER_SAMPLE - 1 }, () => row({ cf: 0.5 }));
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reason, "no_calibratable_voter");
});

test("insufficient data: calibratable voter but too few labels overall", () => {
  const rows = Array.from({ length: V5_MIN_VOTER_SAMPLE }, () => row({ cf: 0.5 }));
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.reason, "insufficient_labels");
});

test("voter scale: mu over positives, threshold median includes zeros", () => {
  const rows: Row[] = [];
  // 400 positives at exactly e^-1, plus 200 zero labels (real negatives).
  for (let i = 0; i < 400; i++) rows.push(row({ cf: Math.exp(-1) }));
  for (let i = 0; i < 200; i++) rows.push(row({ cf: 0 }));
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.cal.sampleN, 400);
  const carol = res.cal.voters.carol;
  assert.ok(Math.abs(carol.mu - (-1)) < 1e-6);
  assert.equal(carol.n, 400);
  // 400× e^-1 and 200× 0 → median is e^-1 (zeros pull percentiles, not this median)
  assert.ok(Math.abs(carol.thresholdEff - Math.exp(-1)) < 1e-6);
});

test("VP normalization: half VP with same cf doubles the efficiency label", () => {
  const rows: Row[] = [
    ...Array.from({ length: 350 }, () => row({ cf: 0.5, vp: 5_000 })),
  ];
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, true);
  if (!res.ok) return;
  // eff = 0.5 / (1.0 × 0.5) = 1 → mu = ln(1) = 0
  assert.ok(Math.abs(res.cal.voters.carol.mu) < 1e-6);
});

test("author effects: EB-shrunk residual split by author, signs recovered", () => {
  const rows: Row[] = [];
  // Same voter, two authors symmetric around mu: good = e^0.4, bad = e^-0.4.
  for (let i = 0; i < 200; i++) rows.push(row({ author: "good", cf: Math.exp(0.4) }));
  for (let i = 0; i < 200; i++) rows.push(row({ author: "bad",  cf: Math.exp(-0.4) }));
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const good = res.cal.authorEffects["carol/good"];
  const bad  = res.cal.authorEffects["carol/bad"];
  assert.equal(good.n, 200);
  // Raw residual ±0.4, shrunk by n/(n+K) = 200/205
  assert.ok(Math.abs(good.effect - 0.4 * (200 / 205)) < 1e-4);
  assert.ok(Math.abs(bad.effect  + 0.4 * (200 / 205)) < 1e-4);
});

test("pending slope: OLS recovers a planted log1p relation exactly", () => {
  const rows: Row[] = [];
  const beta = -0.5;
  for (let i = 1; i <= 320; i++) {
    const pending = i / 4;   // 0.25 … 80 SBD
    rows.push(row({ cf: Math.exp(-1 + beta * Math.log1p(pending)), pending }));
  }
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.cal.pendingSampleN, 320);
  assert.ok(Math.abs(res.cal.betaLogPending - beta) < 1e-4,
    `expected beta≈${beta}, got ${res.cal.betaLogPending}`);
  // Single author, relation fully explained by pending → author effect ≈ 0
  assert.ok(Math.abs(res.cal.authorEffects["carol/alice"].effect) < 1e-4);
});

test("delay bins: planted window effect lands in the right bin", () => {
  const rows: Row[] = [];
  // Bin 1 (10–30 min) is e^0.3 better than bin 2 (30–90 min); equal counts
  // keep the voter mean centered at ±0.15 residuals.
  for (let i = 0; i < 200; i++) rows.push(row({ ageMin: 15, cf: Math.exp(-1 + 0.15) }));
  for (let i = 0; i < 200; i++) rows.push(row({ ageMin: 60, cf: Math.exp(-1 - 0.15) }));
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.ok(Math.abs(res.cal.delayEffects[1] - 0.15) < 1e-6);
  assert.ok(Math.abs(res.cal.delayEffects[2] + 0.15) < 1e-6);
  assert.equal(res.cal.delayEffects[0], 0);   // empty bin stays neutral
});

test("sampleN gate applies to labels of calibratable voters, mixed voters ok", () => {
  const rows: Row[] = [];
  for (let i = 0; i < V5_MIN_FIT_SAMPLE; i++) rows.push(row({ cf: 0.5 }));
  // A second voter below the per-voter gate: ignored, does not break the fit.
  for (let i = 0; i < 5; i++) rows.push(row({ voter: "dave", cf: 0.3 }));
  const res = fitV5Calibration(fakeDb(rows));
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.cal.sampleN, V5_MIN_FIT_SAMPLE);
  assert.equal(res.cal.voters.dave, undefined);
  assert.ok(res.cal.voters.carol);
});
