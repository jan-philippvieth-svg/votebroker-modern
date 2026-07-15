import { test } from "node:test";
import assert from "node:assert/strict";
import {
  V5_DELAY_BIN_EDGES, V5_EB_K, V5_VERSION,
  calcOpportunityScoreV5, delayBinIndex, ebShrink,
  type V5Calibration, type V5Params,
} from "./opportunityScoreV5.js";

// A hand-checkable calibration: voter "carol" realizes e^-1 sp/vp on average,
// bin 1 (10–30 min) is a good window (+0.2), big pools drag efficiency (−0.3).
function fixtureCal(): V5Calibration {
  return {
    version:        V5_VERSION,
    fittedAt:       "2026-07-05T00:00:00.000Z",
    sampleN:        500,
    pendingSampleN: 400,
    voters: {
      carol: { mu: -1, n: 300, thresholdEff: 0.25 },
    },
    delayEffects:   [0, 0.2, 0, -0.1, -0.2, -0.4],
    betaLogPending: -0.3,
    pendingLogMean: Math.log1p(10),
    authorEffects: {
      "carol/alice": { n: 12, effect: 0.5 },
      "carol/mallory": { n: 8, effect: -0.6 },
    },
  };
}

function baseParams(): V5Params {
  return {
    voter: "carol", author: "alice", category: "bevorzugt",
    ageMinutes: 15, remainingHours: 100,
    pendingPayoutSbd: 10,
    v4PGood: 0.8, suggestedWeightBps: 5000,
  };
}

test("delayBinIndex maps ages onto the documented bin edges", () => {
  assert.equal(delayBinIndex(0), 0);
  assert.equal(delayBinIndex(9.99), 0);
  assert.equal(delayBinIndex(10), 1);
  assert.equal(delayBinIndex(29), 1);
  assert.equal(delayBinIndex(30), 2);
  assert.equal(delayBinIndex(239), 3);
  assert.equal(delayBinIndex(1440), V5_DELAY_BIN_EDGES.length);
  assert.equal(delayBinIndex(99999), V5_DELAY_BIN_EDGES.length);
});

test("ebShrink pulls toward 0 by K pseudo-observations", () => {
  assert.equal(ebShrink(1, 0), 0);
  assert.equal(ebShrink(1, V5_EB_K), 0.5);           // n = K → half weight
  assert.ok(ebShrink(1, 1000) > 0.99);               // n ≫ K → ≈ raw mean
  assert.equal(ebShrink(-0.4, V5_EB_K), -0.2);       // sign preserved
});

test("unknown voter → null (v5 cannot score without the voter's scale)", () => {
  const res = calcOpportunityScoreV5({ ...baseParams(), voter: "stranger" }, fixtureCal());
  assert.equal(res, null);
});

test("EV composition: pGood × exp(mu + author + delay + pending)", () => {
  const res = calcOpportunityScoreV5(baseParams(), fixtureCal())!;
  // age 15 → bin 1 (+0.2); pending 10 → term 0 (at the fit mean); author +0.5
  const expectedEff = Math.exp(-1 + 0.5 + 0.2);
  assert.ok(Math.abs(res.components.effSpPerVp - expectedEff) < 1e-6);
  assert.ok(Math.abs(res.evSpPerVp - 0.8 * expectedEff) < 1e-6);
  assert.ok(Math.abs(res.predictedSp - res.evSpPerVp * 0.5) < 1e-6);  // 5000 bps
  assert.equal(res.components.delayBin, 1);
  assert.equal(res.components.pendingUsed, true);
  assert.ok(Math.abs(res.components.pendingTerm) < 1e-9);
  // EV ≈ 0.59 > threshold 0.25 → acts
  assert.equal(res.wouldAct, true);
  assert.equal(res.hardSkip, null);
});

test("missing pending feature → neutral term, flagged in components", () => {
  const res = calcOpportunityScoreV5(
    { ...baseParams(), pendingPayoutSbd: undefined }, fixtureCal(),
  )!;
  assert.equal(res.components.pendingUsed, false);
  assert.equal(res.components.pendingTerm, 0);
});

test("big pool drags EV via the negative pending beta", () => {
  const small = calcOpportunityScoreV5({ ...baseParams(), pendingPayoutSbd: 1 },   fixtureCal())!;
  const big   = calcOpportunityScoreV5({ ...baseParams(), pendingPayoutSbd: 200 }, fixtureCal())!;
  assert.ok(small.evSpPerVp > big.evSpPerVp);
});

test("unknown author falls back to global terms (effect 0)", () => {
  const res = calcOpportunityScoreV5({ ...baseParams(), author: "newcomer" }, fixtureCal())!;
  assert.equal(res.components.authorEffect, 0);
  assert.equal(res.components.authorN, 0);
});

test("hard skips: expired window and category ignorieren never act", () => {
  const expired = calcOpportunityScoreV5({ ...baseParams(), remainingHours: 0 }, fixtureCal())!;
  assert.equal(expired.hardSkip, "Payout-Fenster abgelaufen");
  assert.equal(expired.wouldAct, false);
  assert.ok(expired.evSpPerVp > 0);   // EV still reported for analysis

  const ignored = calcOpportunityScoreV5({ ...baseParams(), category: "ignorieren" }, fixtureCal())!;
  assert.equal(ignored.hardSkip, "Kategorie ignorieren");
  assert.equal(ignored.wouldAct, false);
});

test("score is 50 exactly at the decision threshold, wouldAct at ≥", () => {
  const cal = fixtureCal();
  // Construct EV == threshold: neutral author/delay/pending, pGood 1, mu = ln(thr).
  cal.voters.carol = { mu: Math.log(0.25), n: 300, thresholdEff: 0.25 };
  cal.delayEffects = [0, 0, 0, 0, 0, 0];
  const res = calcOpportunityScoreV5(
    { ...baseParams(), author: "newcomer", pendingPayoutSbd: 10, v4PGood: 1 }, cal,
  )!;
  assert.ok(Math.abs(res.evSpPerVp - 0.25) < 1e-6);
  assert.equal(res.score, 50);
  assert.equal(res.wouldAct, true);

  const below = calcOpportunityScoreV5(
    { ...baseParams(), author: "newcomer", pendingPayoutSbd: 10, v4PGood: 0.5 }, cal,
  )!;
  assert.ok(below.score < 50);
  assert.equal(below.wouldAct, false);
});
