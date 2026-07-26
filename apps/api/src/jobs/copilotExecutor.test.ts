import { test } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateCopilotGuardrails, computeOptimizedWeightBps, computeAuthorDailyCap, type GuardrailInput,
} from "./copilotExecutor.js";

const CAPS = { maxWeightBps: 5_000, vpFloorBps: 8_000, vpResumeBps: 8_300 };
const OPT_CAPS = { maxWeightBps: 5_000, vpFloorBps: 8_000, taperKneeBps: 9_000 };
const AUTHOR_CAPS = { minPerDay: 5, maxPerDay: 15 };

function input(overrides: Partial<GuardrailInput> = {}): GuardrailInput {
  return {
    copilotEnabled:     true,
    autonomyEnabled:    true,
    hasAutoVoteConsent: true,
    vpBps:              9_500,
    inVpCooldown:       false,
    weightBps:          2_500,
    pinned:             false,
    authorVotes24h:     0,
    authorDailyCap:     10,
    caps:               CAPS,
    ...overrides,
  };
}

test("guardrails: happy path passes with strategy weight untouched", () => {
  const r = evaluateCopilotGuardrails(input());
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

test("guardrails: master switch off blocks before anything else", () => {
  const r = evaluateCopilotGuardrails(input({ copilotEnabled: false }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /copilot_disabled/);
});

test("guardrails: autonomy off blocks (observation-only users never broadcast)", () => {
  const r = evaluateCopilotGuardrails(input({ autonomyEnabled: false }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /autonomy_disabled/);
});

test("guardrails: missing auto_vote consent blocks even with autonomy on", () => {
  const r = evaluateCopilotGuardrails(input({ hasAutoVoteConsent: false }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /missing_auto_vote_consent/);
});

test("guardrails: weight above cap is clamped, not rejected", () => {
  const r = evaluateCopilotGuardrails(input({ weightBps: 10_000 }));
  assert.deepEqual(r, { allowed: true, weightBps: 5_000 });
});

test("guardrails: VP floor — vote that would dip below the floor is blocked", () => {
  // 2500 bps weight costs 50 bps VP: 8040 - 50 = 7990 < 8000 → blocked
  const blocked = evaluateCopilotGuardrails(input({ vpBps: 8_040 }));
  assert.equal(blocked.allowed, false);
  assert.match((blocked as { reason: string }).reason, /vp_floor/);
  // 8060 - 50 = 8010 ≥ 8000 → allowed
  const ok = evaluateCopilotGuardrails(input({ vpBps: 8_060 }));
  assert.equal(ok.allowed, true);
});

test("guardrails: VP floor uses the CLAMPED weight cost", () => {
  // Requested 10000 bps (200 bps VP cost) would breach the floor, but clamped
  // 5000 bps costs 100 bps: 8110 - 100 = 8010 ≥ 8000 → allowed at clamped weight.
  const r = evaluateCopilotGuardrails(input({ vpBps: 8_110, weightBps: 10_000 }));
  assert.deepEqual(r, { allowed: true, weightBps: 5_000 });
});

test("guardrails: cooldown blocks below the resume mark (hysteresis band)", () => {
  // 8200 bps is comfortably above the 8000 floor, but the executor is in
  // cooldown and 8200 < 8300 → still paused. No flapping at the boundary.
  const r = evaluateCopilotGuardrails(input({ inVpCooldown: true, vpBps: 8_200 }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /vp_cooldown/);
});

test("guardrails: cooldown lifts at the resume mark", () => {
  const r = evaluateCopilotGuardrails(input({ inVpCooldown: true, vpBps: 8_300 }));
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

test("guardrails: without cooldown the band between floor and resume is votable", () => {
  // Fresh state (e.g. VP spent manually, floor never breached by the copilot):
  // 8100 - 50 = 8050 ≥ 8000 → allowed even though 8100 < resume mark.
  const r = evaluateCopilotGuardrails(input({ vpBps: 8_100 }));
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

test("guardrails: zero weight is rejected", () => {
  const r = evaluateCopilotGuardrails(input({ weightBps: 0 }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /zero_weight/);
});

test("guardrails: pinned rule keeps its full user-configured weight (no 50 % clamp)", () => {
  const r = evaluateCopilotGuardrails(input({ weightBps: 10_000, pinned: true }));
  assert.deepEqual(r, { allowed: true, weightBps: 10_000 });
});

test("guardrails: pinned rule still respects the VP floor", () => {
  // 10000 bps weight costs 200 bps VP: 8150 - 200 = 7950 < 8000 → blocked.
  const r = evaluateCopilotGuardrails(input({ weightBps: 10_000, pinned: true, vpBps: 8_150 }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /vp_floor/);
});

test("guardrails: author at their daily cap is blocked", () => {
  const r = evaluateCopilotGuardrails(input({ authorVotes24h: 10, authorDailyCap: 10 }));
  assert.equal(r.allowed, false);
  assert.match((r as { reason: string }).reason, /author_daily_cap \(10\/10\)/);
});

test("guardrails: author below their daily cap passes", () => {
  const r = evaluateCopilotGuardrails(input({ authorVotes24h: 9, authorDailyCap: 10 }));
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

test("guardrails: pinned rule ignores the author cap (user intent)", () => {
  const r = evaluateCopilotGuardrails(input({ authorVotes24h: 10, authorDailyCap: 10, pinned: true }));
  assert.deepEqual(r, { allowed: true, weightBps: 2_500 });
});

// ── Per-author daily cap ──────────────────────────────────────────────────────

test("author cap: scales linearly from min at the threshold to max at pGood = 1", () => {
  const atThreshold = computeAuthorDailyCap({ pGood: 0.5, threshold: 0.5, caps: AUTHOR_CAPS });
  assert.equal(atThreshold, 5);
  const strong = computeAuthorDailyCap({ pGood: 0.89, threshold: 0.5, caps: AUTHOR_CAPS });
  assert.equal(strong, 13);              // q = 0.78 → 5 + 10×0.78 = 12.8 → 13
  const perfect = computeAuthorDailyCap({ pGood: 1, threshold: 0.5, caps: AUTHOR_CAPS });
  assert.equal(perfect, 15);
});

test("author cap: missing v4 fields degrade to the conservative minimum", () => {
  const cap = computeAuthorDailyCap({ pGood: null, threshold: null, caps: AUTHOR_CAPS });
  assert.equal(cap, 5);
});

// ── Weight optimizer ──────────────────────────────────────────────────────────

test("optimizer: top-quality candidate reaches the 50 % cap at full VP", () => {
  // q = (0.95 − 0.5)/0.5 = 0.9 → 1000 + 4000×0.9 = 4600 at g = 1.
  const w = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, caps: OPT_CAPS });
  assert.equal(w, 4_600);
  const wMax = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 1, threshold: 0.5, vpBps: 10_000, caps: OPT_CAPS });
  assert.equal(wMax, 5_000);
});

test("optimizer: barely-above-threshold candidate keeps its strategy base weight", () => {
  const w = computeOptimizedWeightBps({ baseWeightBps: 1_500, pGood: 0.5, threshold: 0.5, vpBps: 10_000, caps: OPT_CAPS });
  assert.equal(w, 1_500);
});

test("optimizer: generosity is full above the knee and tapers toward the floor", () => {
  const at95 = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 9_500, caps: OPT_CAPS });
  assert.equal(at95, 4_600);              // g = 1 above the 90 % knee
  const at85 = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 8_500, caps: OPT_CAPS });
  assert.equal(at85, 2_300);              // g = 0.5 halfway between floor and knee
  const atFloor = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 8_000, caps: OPT_CAPS });
  assert.equal(atFloor, 0);               // g = 0 at the floor (hysteresis pauses anyway)
});

test("optimizer: base above the cap is capped, quality cannot lower it below the cap", () => {
  // lieblingsautor with 75 % strategy weight: b = min(7500, 5000) = 5000 → always 5000 at g = 1.
  const w = computeOptimizedWeightBps({ baseWeightBps: 7_500, pGood: 0.6, threshold: 0.5, vpBps: 10_000, caps: OPT_CAPS });
  assert.equal(w, 5_000);
});

test("optimizer: missing v4 fields degrade to VP-scaled base weight", () => {
  const w = computeOptimizedWeightBps({ baseWeightBps: 2_000, pGood: null, threshold: null, vpBps: 10_000, caps: OPT_CAPS });
  assert.equal(w, 2_000);
});

// ── Yield layer (ADR-009) ─────────────────────────────────────────────────────

test("yield: absent or null multiplier is bit-identical to legacy behavior", () => {
  const legacy  = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, caps: OPT_CAPS });
  const absent  = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, yieldMultiplier: undefined, caps: OPT_CAPS });
  const nulled  = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, yieldMultiplier: null, caps: OPT_CAPS });
  const neutral = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, yieldMultiplier: 1, caps: OPT_CAPS });
  assert.equal(absent, legacy);
  assert.equal(nulled, legacy);
  assert.equal(neutral, legacy);
});

test("yield: weak author keeps a damped boost, base weight is never reduced", () => {
  // q = 0.9, m = 0.5 → 1000 + 4000×0.45 = 2800 (vs 4600 legacy)
  const w = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, yieldMultiplier: 0.5, caps: OPT_CAPS });
  assert.equal(w, 2_800);
  // even m at the exploration floor never cuts below the strategy base
  const floor = computeOptimizedWeightBps({ baseWeightBps: 1_500, pGood: 0.5, threshold: 0.5, vpBps: 10_000, yieldMultiplier: 0.4, caps: OPT_CAPS });
  assert.equal(floor, 1_500);
});

test("yield: strong author accelerates but clamp01 holds the hard cap", () => {
  // q = 0.6, m = 1.3 → q_eff = 0.78 → 1000 + 4000×0.78 = 4120
  const w = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.8, threshold: 0.5, vpBps: 10_000, yieldMultiplier: 1.3, caps: OPT_CAPS });
  assert.equal(w, 4_120);
  // q = 0.9, m = 1.3 → q_eff = 1.17 → clamped to 1 → exactly maxWeightBps, never above
  const capped = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, yieldMultiplier: 1.3, caps: OPT_CAPS });
  assert.equal(capped, 5_000);
});

test("yield: multiplier without v4 quality changes nothing (q = 0 stays 0)", () => {
  const w = computeOptimizedWeightBps({ baseWeightBps: 2_000, pGood: null, threshold: null, vpBps: 10_000, yieldMultiplier: 1.3, caps: OPT_CAPS });
  assert.equal(w, 2_000);
});

test("yield: degenerate multiplier (0 or negative) degrades to neutral", () => {
  const legacy = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, caps: OPT_CAPS });
  const zero   = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, yieldMultiplier: 0, caps: OPT_CAPS });
  const neg    = computeOptimizedWeightBps({ baseWeightBps: 1_000, pGood: 0.95, threshold: 0.5, vpBps: 10_000, yieldMultiplier: -2, caps: OPT_CAPS });
  assert.equal(zero, legacy);
  assert.equal(neg, legacy);
});
